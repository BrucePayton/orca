import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { AIFC_RUNTIME_DIRNAME } from './asset-mounter'
import { AifcNodeBridgeClient } from './bridge-client'
import { AifcIdleSensor } from './idle-sensor'
import { parseAifcCliArgs } from './index'
import {
  createDefaultSandboxPolicy,
  isNodeEventFrame,
  isNodeHeartbeatFrame,
  isNodeRegisterFrame,
  isNodeRpcResponseFrame,
  type NodeEventFrame,
  type NodeHeartbeatFrame,
  type NodeRegisterFrame,
  type NodeRpcMethod,
  type NodeRpcParamsMap,
  type NodeRpcResponseFrame
} from './protocol'

const FIXED_REGISTERED_AT = 1_700_000_000_000

type MockGatewayHarness = {
  url: string
  received: unknown[]
  registers: NodeRegisterFrame[]
  heartbeats: NodeHeartbeatFrame[]
  events: NodeEventFrame[]
  callRpc: <M extends NodeRpcMethod>(
    method: M,
    params: NodeRpcParamsMap[M]
  ) => Promise<NodeRpcResponseFrame<M>>
  dropActiveSocket: () => void
  close: () => Promise<void>
}

async function startMockGateway(heartbeatIntervalMs = 40): Promise<MockGatewayHarness> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()))
  const address = wss.address()
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP AddressInfo from WebSocketServer')
  }
  const port = (address satisfies AddressInfo).port
  const received: unknown[] = []
  const registers: NodeRegisterFrame[] = []
  const heartbeats: NodeHeartbeatFrame[] = []
  const events: NodeEventFrame[] = []
  const pendingRpc = new Map<string, (frame: NodeRpcResponseFrame) => void>()
  let activeSocket: WebSocket | null = null
  let rpcCounter = 0

  wss.on('connection', (socket) => {
    activeSocket = socket
    socket.send(
      JSON.stringify({
        type: 'event',
        event: 'node.bridge.ready',
        data: { message: 'ready', heartbeatIntervalMs, heartbeatTimeoutMs: 60_000 }
      })
    )
    socket.on('message', (raw) => {
      const parsed: unknown = JSON.parse(raw.toString('utf8'))
      received.push(parsed)
      if (isNodeRegisterFrame(parsed)) {
        registers.push(parsed)
        socket.send(
          JSON.stringify({
            type: 'node.register_ok',
            nodeId: parsed.nodeId,
            tenantId: parsed.tenantId ?? 'tenant-default',
            registeredAt: FIXED_REGISTERED_AT,
            heartbeatIntervalMs
          })
        )
      } else if (isNodeHeartbeatFrame(parsed)) {
        heartbeats.push(parsed)
      } else if (isNodeEventFrame(parsed)) {
        events.push(parsed)
      } else if (isNodeRpcResponseFrame(parsed)) {
        pendingRpc.get(parsed.id)?.(parsed)
        pendingRpc.delete(parsed.id)
      }
    })
  })

  return {
    url: `ws://127.0.0.1:${port}/ws/node-bridge`,
    received,
    registers,
    heartbeats,
    events,
    callRpc<M extends NodeRpcMethod>(
      method: M,
      params: NodeRpcParamsMap[M]
    ): Promise<NodeRpcResponseFrame<M>> {
      if (!activeSocket) {
        return Promise.reject(new Error('No active node socket'))
      }
      rpcCounter += 1
      const id = `rpc_${rpcCounter}`
      const sock = activeSocket
      return new Promise((resolve) => {
        pendingRpc.set(id, (frame) => {
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: RPC response frame matches the request method for this correlation id.
          resolve(frame as NodeRpcResponseFrame<M>)
        })
        sock.send(JSON.stringify({ type: 'req', id, method, params }))
      })
    },
    dropActiveSocket(): void {
      activeSocket?.close(1012, 'restart')
    },
    async close(): Promise<void> {
      for (const client of wss.clients) {
        client.terminate()
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
  }
}

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@aifc.local'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'AIFC Test'], { cwd: repoDir })
  writeFileSync(path.join(repoDir, 'README.md'), '# test repo\n')
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
  execFileSync('git', ['commit', '-qm', 'initial commit'], { cwd: repoDir })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()
}

describe('AifcNodeBridgeClient and CLI argument parser', () => {
  let tempRoot: string
  let allowedRepo: string
  let unauthorizedRepo: string
  let worktreeBaseDir: string
  let initialSha: string
  let gateway: MockGatewayHarness | null = null
  let client: AifcNodeBridgeClient | null = null

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(tmpdir(), 'aifc-bridge-test-'))
    allowedRepo = path.join(tempRoot, 'allowed-repo')
    unauthorizedRepo = path.join(tempRoot, 'unauthorized-repo')
    worktreeBaseDir = path.join(tempRoot, 'managed-worktrees')
    initialSha = initGitRepo(allowedRepo)
    initGitRepo(unauthorizedRepo)
  })

  afterEach(async () => {
    await client?.stop()
    client = null
    await gateway?.close()
    gateway = null
    rmSync(tempRoot, { recursive: true, force: true })
  })

  it('parses CLI flags including idle sensor options and defaults nodeId to aifc-node-<hostname>', () => {
    expect(parseAifcCliArgs(['--help'], tempRoot)).toEqual({ kind: 'help' })
    expect(parseAifcCliArgs(['bridge', '--help'], tempRoot)).toEqual({ kind: 'help' })

    const missingRepo = parseAifcCliArgs(
      ['bridge', '--gateway', 'ws://127.0.0.1:3001/ws/node-bridge', '--token', 'tok'],
      tempRoot
    )
    expect(missingRepo.kind).toBe('error')

    const badWindow = parseAifcCliArgs(
      [
        'bridge',
        '--gateway',
        'ws://127.0.0.1:3001/ws/node-bridge',
        '--token',
        'tok',
        '--repo',
        allowedRepo,
        '--active-window',
        'invalid-window'
      ],
      tempRoot
    )
    expect(badWindow.kind).toBe('error')

    const defaultId = parseAifcCliArgs(
      [
        'bridge',
        '--gateway',
        'ws://127.0.0.1:3001/ws/node-bridge',
        '--token',
        'secret-tok',
        '--repo',
        allowedRepo
      ],
      tempRoot
    )
    expect(defaultId.kind).toBe('bridge')
    if (defaultId.kind === 'bridge') {
      expect(defaultId.options.nodeId?.startsWith('aifc-node-')).toBe(true)
      expect(defaultId.options.idleThresholdSec).toBe(180)
      expect(defaultId.options.preemptOnUserActive).toBe(true)
    }

    const valid = parseAifcCliArgs(
      [
        'bridge',
        '--gateway',
        'ws://127.0.0.1:3001/ws/node-bridge',
        '--token',
        'secret-tok',
        '--node-id',
        'aifc-node-1',
        '--repo',
        allowedRepo,
        '--tenant-id',
        'tenant-abc',
        '--max-slots',
        '2',
        '--sandbox',
        'process-guarded',
        '--idle-threshold-sec',
        '120',
        '--active-window',
        '22:00-08:00',
        '--no-preempt-on-user-active'
      ],
      tempRoot
    )
    expect(valid).toMatchObject({
      kind: 'bridge',
      options: {
        nodeId: 'aifc-node-1',
        tenantId: 'tenant-abc',
        maxSlots: 2,
        sandboxBackend: 'process-guarded',
        idleThresholdSec: 120,
        activeWindow: '22:00-08:00',
        preemptOnUserActive: false,
        repoRoots: [allowedRepo]
      }
    })
  })

  it('registers as aifc-node with idle telemetry, emits heartbeats, and reconnects on drop', async () => {
    gateway = await startMockGateway(35)
    const idleSensor = new AifcIdleSensor({
      idleThresholdSec: 180,
      sampleHidIdleSec: () => 320,
      sampleSystemMetrics: () => ({ cpuLoad1m: 1.1, memoryFreePct: 70 })
    })
    client = new AifcNodeBridgeClient({
      gatewayUrl: gateway.url,
      token: 'node-token-1',
      nodeId: 'aifc-test-node',
      tenantId: 'tenant-001',
      repoRoots: [allowedRepo],
      maxSlots: 2,
      sandboxBackend: 'process-guarded',
      worktreeBaseDir,
      idleSensor,
      reconnectInitialDelayMs: 30,
      reconnectMaxDelayMs: 120
    })
    client.start()

    await vi.waitFor(() => {
      expect(gateway?.registers.length).toBe(1)
      expect(gateway?.heartbeats.length).toBeGreaterThanOrEqual(1)
    })

    const reg = gateway.registers[0]
    expect(reg?.hostType).toBe('aifc-node')
    expect(reg?.token).toBe('node-token-1')
    expect(reg?.nodeId).toBe('aifc-test-node')
    expect(reg?.tenantId).toBe('tenant-001')
    expect(reg?.repoRoots).toEqual([realpathSync(allowedRepo)])
    expect(reg?.capabilities.maxConcurrentSlots).toBe(2)
    expect(reg?.availability).toBe('idle_ready')
    expect(reg?.telemetry).toMatchObject({
      hidIdleSec: 320,
      cpuLoad1m: 1.1,
      memoryFreePct: 70,
      userActive: false,
      inAllowedWindow: true
    })

    const hb = gateway.heartbeats[0]
    expect(hb?.activeSlots).toBe(0)
    expect(hb?.maxSlots).toBe(2)
    expect(hb?.status).toBe('idle')
    expect(hb?.availability).toBe('idle_ready')
    expect(hb?.telemetry?.hidIdleSec).toBe(320)

    gateway.dropActiveSocket()
    await vi.waitFor(() => {
      expect(gateway?.registers.length).toBe(2)
    })
  })

  it('mounts ephemeral assets during dispatch.execute, merges via worktree.merge (ff-only, squash, conflict rollback), and cleans up', async () => {
    gateway = await startMockGateway(200)
    client = new AifcNodeBridgeClient({
      gatewayUrl: gateway.url,
      token: 'node-token-2',
      nodeId: 'aifc-wt-node',
      repoRoots: [allowedRepo],
      maxSlots: 2,
      worktreeBaseDir
    })
    client.start()
    await vi.waitFor(() => expect(gateway?.registers.length).toBe(1))

    const deniedProvision = await gateway.callRpc('worktree.provision', {
      dispatchId: 'dsp_denied',
      repoRoot: unauthorizedRepo,
      baseRef: 'HEAD',
      branchName: 'wt/denied',
      mode: 'new-child'
    })
    expect(deniedProvision).toMatchObject({ ok: false, error: { code: 'REPO_NOT_ALLOWED' } })

    const provisioned = await gateway.callRpc('worktree.provision', {
      dispatchId: 'dsp_ff_1',
      repoRoot: allowedRepo,
      baseRef: 'main',
      branchName: 'wt/p1-ff-1',
      mode: 'new-child'
    })
    expect(provisioned.ok).toBe(true)
    if (!provisioned.ok) {
      throw new Error(`Expected provision to succeed: ${provisioned.error.message}`)
    }
    const wt1 = provisioned.result.worktreePath
    expect(provisioned.result.headSha).toBe(initialSha)

    const execRes = await gateway.callRpc('dispatch.execute', {
      dispatchId: 'dsp_ff_1',
      runId: 'run_1',
      taskId: 'task_1',
      worktreePath: wt1,
      dialect: 'gemini',
      prompt: 'Verify mounted assets and commit result.txt',
      mountedAssets: {
        mcpServers: [
          {
            id: 'mcp_1',
            namespace: 'aifc',
            name: 'repo-tools',
            version: '1.0.0',
            transport: 'stdio',
            command: 'node',
            args: ['mcp.js'],
            envRefs: ['API_KEY']
          }
        ],
        skills: [
          {
            id: 'skill_1',
            namespace: 'aifc',
            name: 'strict-check',
            version: '1.0.0',
            contentMd: 'Always run strict gate.\n'
          }
        ]
      },
      command:
        'test -f "$AIFC_MCP_CONFIG_PATH" && test -f "$AIFC_SKILLS_DIR/strict-check/SKILL.md" && printf "asset-ok:%s\\n" "$AIFC_BACKGROUND_LAUNCH" && printf "created\\n" > result.txt && git add . && git commit -qm "feat: add result"',
      sandboxPolicy: createDefaultSandboxPolicy(wt1)
    })
    expect(execRes.ok).toBe(true)

    await vi.waitFor(() => {
      expect(
        gateway?.events.some(
          (e) => e.event === 'dispatch.completed' && e.data.dispatchId === 'dsp_ff_1'
        )
      ).toBe(true)
    })

    expect(existsSync(path.join(wt1, AIFC_RUNTIME_DIRNAME))).toBe(false)

    const logs = gateway.events
      .filter(
        (e): e is NodeEventFrame<'dispatch.log'> =>
          e.event === 'dispatch.log' && e.data.dispatchId === 'dsp_ff_1'
      )
      .map((l) => l.data.chunk)
      .join('')
    expect(logs).toContain('asset-ok:1')

    const completed = gateway.events.find(
      (e): e is NodeEventFrame<'dispatch.completed'> =>
        e.event === 'dispatch.completed' && e.data.dispatchId === 'dsp_ff_1'
    )
    expect(completed?.data.changedFiles).toEqual(['result.txt'])
    expect(completed?.data.gatePassed).toBe(true)
    expect(completed?.data.exitCode).toBe(0)

    const ffMerge = await gateway.callRpc('worktree.merge', {
      repoRoot: allowedRepo,
      worktreePath: wt1,
      branchName: 'wt/p1-ff-1',
      baseRef: 'main',
      strategy: 'ff-only'
    })
    expect(ffMerge).toMatchObject({
      ok: true,
      result: { merged: true, mergeCommitSha: completed?.data.commitSha }
    })
    expect(readFileSync(path.join(allowedRepo, 'result.txt'), 'utf8')).toBe('created\n')

    const cleanup1 = await gateway.callRpc('worktree.cleanup', {
      repoRoot: allowedRepo,
      worktreePath: wt1,
      branchName: 'wt/p1-ff-1',
      force: true
    })
    expect(cleanup1).toMatchObject({ ok: true, result: { cleaned: true } })
    expect(existsSync(wt1)).toBe(false)

    // Verify squash merge
    const provSquash = await gateway.callRpc('worktree.provision', {
      dispatchId: 'dsp_sq_2',
      repoRoot: allowedRepo,
      baseRef: 'main',
      branchName: 'wt/p1-squash-2',
      mode: 'new-child'
    })
    if (!provSquash.ok) {
      throw new Error(provSquash.error.message)
    }
    const wt2 = provSquash.result.worktreePath
    writeFileSync(path.join(wt2, 'squash.txt'), 'step-1\n')
    execFileSync('git', ['add', 'squash.txt'], { cwd: wt2 })
    execFileSync('git', ['commit', '-qm', 'wip 1'], { cwd: wt2 })
    writeFileSync(path.join(wt2, 'squash.txt'), 'step-2\n')
    execFileSync('git', ['commit', '-qam', 'wip 2'], { cwd: wt2 })

    const sqMerge = await gateway.callRpc('worktree.merge', {
      repoRoot: allowedRepo,
      worktreePath: wt2,
      branchName: 'wt/p1-squash-2',
      baseRef: 'main',
      strategy: 'squash',
      commitMessage: 'feat: squashed deliverable'
    })
    expect(sqMerge.ok).toBe(true)
    if (sqMerge.ok) {
      expect(sqMerge.result.merged).toBe(true)
      expect(sqMerge.result.mergeCommitSha).toMatch(/^[0-9a-f]{40}$/)
    }
    expect(readFileSync(path.join(allowedRepo, 'squash.txt'), 'utf8')).toBe('step-2\n')

    await gateway.callRpc('worktree.cleanup', {
      repoRoot: allowedRepo,
      worktreePath: wt2,
      branchName: 'wt/p1-squash-2',
      force: true
    })

    // Verify conflict detection & clean git merge --abort rollback
    const provConflict = await gateway.callRpc('worktree.provision', {
      dispatchId: 'dsp_conf_3',
      repoRoot: allowedRepo,
      baseRef: 'main',
      branchName: 'wt/p1-conflict-3',
      mode: 'new-child'
    })
    if (!provConflict.ok) {
      throw new Error(provConflict.error.message)
    }
    const wt3 = provConflict.result.worktreePath
    writeFileSync(path.join(wt3, 'README.md'), '# branch edit\n')
    execFileSync('git', ['commit', '-qam', 'branch conflict edit'], { cwd: wt3 })

    writeFileSync(path.join(allowedRepo, 'README.md'), '# main competing edit\n')
    execFileSync('git', ['commit', '-qam', 'main competing edit'], { cwd: allowedRepo })
    const mainHeadBeforeConflict = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: allowedRepo,
      encoding: 'utf8'
    }).trim()

    const conflictMerge = await gateway.callRpc('worktree.merge', {
      repoRoot: allowedRepo,
      worktreePath: wt3,
      branchName: 'wt/p1-conflict-3',
      baseRef: 'main',
      strategy: 'ff-only'
    })
    expect(conflictMerge).toMatchObject({
      ok: true,
      result: { merged: false, conflictFiles: ['README.md'] }
    })

    const repoStatusAfterAbort = execFileSync('git', ['status', '--porcelain'], {
      cwd: allowedRepo,
      encoding: 'utf8'
    }).trim()
    const mainHeadAfterConflict = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: allowedRepo,
      encoding: 'utf8'
    }).trim()
    expect(repoStatusAfterAbort).toBe('')
    expect(mainHeadAfterConflict).toBe(mainHeadBeforeConflict)

    await gateway.callRpc('worktree.cleanup', {
      repoRoot: allowedRepo,
      worktreePath: wt3,
      branchName: 'wt/p1-conflict-3',
      force: true
    })
  })

  it('preempts running idle-priority dispatches upon user activity (<15s) and emits node.preempted', async () => {
    let hidIdleSec = 300
    const idleSensor = new AifcIdleSensor({
      idleThresholdSec: 180,
      preemptOnUserActive: true,
      sampleHidIdleSec: () => hidIdleSec,
      sampleSystemMetrics: () => ({ cpuLoad1m: 0.8, memoryFreePct: 72 })
    })
    gateway = await startMockGateway(200)
    client = new AifcNodeBridgeClient({
      gatewayUrl: gateway.url,
      token: 'node-token-preempt',
      nodeId: 'aifc-preempt-node',
      repoRoots: [allowedRepo],
      maxSlots: 1,
      sandboxBackend: 'process-guarded',
      worktreeBaseDir,
      idleSensor,
      idlePollIntervalMs: 25
    })
    client.start()
    await vi.waitFor(() => expect(gateway?.registers.length).toBe(1))

    const idleExec = await gateway.callRpc('dispatch.execute', {
      dispatchId: 'dsp_idle_preempt',
      runId: 'run_idle',
      taskId: 'task_idle_1',
      worktreePath: allowedRepo,
      dialect: 'gemini',
      priority: 'idle',
      prompt: 'background idle job',
      command: 'node -e "setInterval(() => {}, 1000)"',
      sandboxPolicy: createDefaultSandboxPolicy(allowedRepo, { backend: 'process-guarded' })
    })
    expect(idleExec.ok).toBe(true)

    await vi.waitFor(async () => {
      const probe = await gateway?.callRpc('dispatch.probe', { dispatchId: 'dsp_idle_preempt' })
      expect(probe).toMatchObject({ ok: true, result: { liveness: 'verified_alive' } })
    })

    // Simulate workstation user touching keyboard/mouse (hidIdleSec < 15)
    hidIdleSec = 4

    await vi.waitFor(() => {
      expect(
        gateway?.events.some(
          (e) => e.event === 'node.preempted' && e.data.dispatchId === 'dsp_idle_preempt'
        )
      ).toBe(true)
    })

    const preemptEvt = gateway.events.find(
      (e): e is NodeEventFrame<'node.preempted'> =>
        e.event === 'node.preempted' && e.data.dispatchId === 'dsp_idle_preempt'
    )
    expect(preemptEvt?.data).toMatchObject({
      nodeId: 'aifc-preempt-node',
      dispatchId: 'dsp_idle_preempt',
      runId: 'run_idle',
      taskId: 'task_idle_1',
      reason: 'user_active',
      hidIdleSec: 4
    })
    expect(
      gateway.events.some(
        (e) => e.event === 'dispatch.failed' && e.data.dispatchId === 'dsp_idle_preempt'
      )
    ).toBe(false)
    expect(idleSensor.getPreemptCount()).toBe(1)

    const probeAfter = await gateway.callRpc('dispatch.probe', { dispatchId: 'dsp_idle_preempt' })
    expect(probeAfter).toMatchObject({ ok: true, result: { liveness: 'confirmed_exited' } })
  })

  it('enforces maxSlots concurrency limits, probes liveness, cancels active runs, and reports sandbox_blocked', async () => {
    gateway = await startMockGateway(200)
    client = new AifcNodeBridgeClient({
      gatewayUrl: gateway.url,
      token: 'node-token-3',
      nodeId: 'aifc-slot-node',
      repoRoots: [allowedRepo],
      maxSlots: 1,
      sandboxBackend: 'process-guarded',
      worktreeBaseDir
    })
    client.start()
    await vi.waitFor(() => expect(gateway?.registers.length).toBe(1))

    const blockedRes = await gateway.callRpc('dispatch.execute', {
      dispatchId: 'dsp_blocked',
      runId: 'run_sec',
      taskId: 'task_sec',
      worktreePath: allowedRepo,
      dialect: 'codex',
      prompt: 'attempt forbidden read',
      command: 'cat ~/.ssh/id_rsa',
      sandboxPolicy: createDefaultSandboxPolicy(allowedRepo, { backend: 'process-guarded' })
    })
    expect(blockedRes).toMatchObject({ ok: false, error: { code: 'SANDBOX_BLOCKED' } })
    const failedEvt = gateway.events.find(
      (e): e is NodeEventFrame<'dispatch.failed'> =>
        e.event === 'dispatch.failed' && e.data.dispatchId === 'dsp_blocked'
    )
    expect(failedEvt?.data.reason).toBe('sandbox_blocked')

    const longRun = await gateway.callRpc('dispatch.execute', {
      dispatchId: 'dsp_long',
      runId: 'run_slot',
      taskId: 'task_slot_1',
      worktreePath: allowedRepo,
      dialect: 'gemini',
      prompt: 'hold slot',
      command: 'node -e "setInterval(() => {}, 1000)"',
      sandboxPolicy: createDefaultSandboxPolicy(allowedRepo, { backend: 'process-guarded' })
    })
    expect(longRun.ok).toBe(true)

    await vi.waitFor(async () => {
      const probe = await gateway?.callRpc('dispatch.probe', { dispatchId: 'dsp_long' })
      expect(probe).toMatchObject({ ok: true, result: { liveness: 'verified_alive' } })
    })

    const secondSlot = await gateway.callRpc('dispatch.execute', {
      dispatchId: 'dsp_overflow',
      runId: 'run_slot',
      taskId: 'task_slot_2',
      worktreePath: allowedRepo,
      dialect: 'gemini',
      prompt: 'overflow slot',
      command: 'echo hi',
      sandboxPolicy: createDefaultSandboxPolicy(allowedRepo, { backend: 'process-guarded' })
    })
    expect(secondSlot).toMatchObject({ ok: false, error: { code: 'MAX_SLOTS_EXCEEDED' } })

    const cancelRes = await gateway.callRpc('dispatch.cancel', {
      dispatchId: 'dsp_long',
      reason: 'user_cancelled'
    })
    expect(cancelRes).toMatchObject({ ok: true, result: { cancelled: true } })

    const probeAfter = await gateway.callRpc('dispatch.probe', { dispatchId: 'dsp_long' })
    expect(probeAfter).toMatchObject({ ok: true, result: { liveness: 'confirmed_exited' } })

    const gateFailExec = await gateway.callRpc('dispatch.execute', {
      dispatchId: 'dsp_gate_fail',
      runId: 'run_gate',
      taskId: 'task_gate_1',
      worktreePath: allowedRepo,
      dialect: 'gemini',
      prompt: 'succeed main command then fail gate with code 2',
      command: 'printf "main-ok\\n"',
      gateCommand: 'exit 2',
      sandboxPolicy: createDefaultSandboxPolicy(allowedRepo, { backend: 'process-guarded' })
    })
    expect(gateFailExec.ok).toBe(true)

    await vi.waitFor(() => {
      expect(
        gateway?.events.some(
          (e) => e.event === 'dispatch.completed' && e.data.dispatchId === 'dsp_gate_fail'
        )
      ).toBe(true)
    })

    const gateFailedCompleted = gateway.events.find(
      (e): e is NodeEventFrame<'dispatch.completed'> =>
        e.event === 'dispatch.completed' && e.data.dispatchId === 'dsp_gate_fail'
    )
    expect(gateFailedCompleted?.data).toMatchObject({
      dispatchId: 'dsp_gate_fail',
      gateCommand: 'exit 2',
      gatePassed: false,
      exitCode: 2
    })
  })

  it('mounts EXPERIENCE.md standalone and with mountedAssets, injects AIFC_EXPERIENCE_* env vars, excludes .aifc-runtime from changedFiles, and cleans up on success or failure', async () => {
    gateway = await startMockGateway(200)
    client = new AifcNodeBridgeClient({
      gatewayUrl: gateway.url,
      token: 'node-token-exp',
      nodeId: 'aifc-exp-node',
      repoRoots: [allowedRepo],
      maxSlots: 2,
      worktreeBaseDir
    })
    client.start()
    await vi.waitFor(() => expect(gateway?.registers.length).toBe(1))

    const provisioned = await gateway.callRpc('worktree.provision', {
      dispatchId: 'dsp_exp_only',
      repoRoot: allowedRepo,
      baseRef: 'main',
      branchName: 'wt/p2-exp-mount',
      mode: 'new-child'
    })
    if (!provisioned.ok) {
      throw new Error(provisioned.error.message)
    }
    const wtExp = provisioned.result.worktreePath
    const hasEvt = (event: NodeEventFrame['event'], id: string) =>
      gateway?.events.some(
        (e) => e.event === event && 'dispatchId' in e.data && e.data.dispatchId === id
      )
    const logsFor = (id: string) =>
      gateway?.events
        .filter(
          (e): e is NodeEventFrame<'dispatch.log'> =>
            e.event === 'dispatch.log' && e.data.dispatchId === id
        )
        .map((l) => l.data.chunk)
        .join('') ?? ''

    // 1. Standalone mountedExperiences (without mountedAssets)
    const standaloneExec = await gateway.callRpc('dispatch.execute', {
      dispatchId: 'dsp_exp_only',
      runId: 'run_exp_1',
      taskId: 'task_exp_1',
      worktreePath: wtExp,
      dialect: 'gemini',
      prompt: 'Apply anti-pitfall guidance and commit deliverable',
      mountedExperiences: [
        {
          id: 'exp_pitfall_1',
          title: 'Clean ephemeral runtime files before merge',
          rootCause: 'Residual untracked files polluted worktree merge checks.',
          solution: 'Mount ephemeral files only inside .aifc-runtime and auto-clean.',
          pitfalls: ['Never commit .aifc-runtime', 'Never write to global home config'],
          tags: ['worktree', 'cleanup'],
          score: 0.91
        },
        {
          id: 'exp_pitfall_2',
          title: 'Preserve real gate exit code',
          rootCause: 'Non-zero gate exit code was normalized to 0.',
          solution: 'Propagate gate failure exit code in dispatch.completed.',
          pitfalls: ['Check gatePassed before auto-merge'],
          tags: ['gate'],
          score: 0.84
        }
      ],
      command:
        'test -f "$AIFC_EXPERIENCE_PATH" && grep -q "exp_pitfall_1" "$AIFC_EXPERIENCE_PATH" && grep -q "0.91" "$AIFC_EXPERIENCE_PATH" && printf "exp-standalone:%s\\n" "$AIFC_EXPERIENCE_IDS" && printf "done\\n" > exp-deliverable.txt && git add . && git commit -qm "feat: apply mounted experiences"',
      gateCommand:
        'test -f "$AIFC_EXPERIENCE_PATH" && test "$AIFC_EXPERIENCE_IDS" = "exp_pitfall_1,exp_pitfall_2"',
      sandboxPolicy: createDefaultSandboxPolicy(wtExp)
    })
    expect(standaloneExec.ok).toBe(true)

    await vi.waitFor(() => expect(hasEvt('dispatch.completed', 'dsp_exp_only')).toBe(true))
    expect(existsSync(path.join(wtExp, AIFC_RUNTIME_DIRNAME))).toBe(false)
    expect(logsFor('dsp_exp_only')).toContain('exp-standalone:exp_pitfall_1,exp_pitfall_2')

    const standaloneCompleted = gateway.events.find(
      (e): e is NodeEventFrame<'dispatch.completed'> =>
        e.event === 'dispatch.completed' && e.data.dispatchId === 'dsp_exp_only'
    )
    expect(standaloneCompleted?.data).toMatchObject({
      changedFiles: ['exp-deliverable.txt'],
      gatePassed: true,
      exitCode: 0
    })
    const gitTreeArgs = ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']
    expect(execFileSync('git', gitTreeArgs, { cwd: wtExp, encoding: 'utf8' }).trim()).toBe(
      'exp-deliverable.txt'
    )

    // 2. Combined mountedAssets + mountedExperiences with failing exit code (verify zero residue on failure)
    const comboFailExec = await gateway.callRpc('dispatch.execute', {
      dispatchId: 'dsp_exp_combo_fail',
      runId: 'run_exp_2',
      taskId: 'task_exp_2',
      worktreePath: wtExp,
      dialect: 'codex',
      prompt: 'Verify co-mounted assets + experience env vars then exit non-zero',
      mountedAssets: {
        mcpServers: [
          {
            id: 'mcp_audit',
            namespace: 'aifc',
            name: 'audit-mcp',
            version: '1.0.0',
            transport: 'stdio',
            command: 'node',
            args: ['audit.js'],
            envRefs: ['AUDIT_TOKEN']
          }
        ],
        skills: [
          {
            id: 'skill_safe',
            namespace: 'aifc',
            name: 'safe-patch',
            version: '1.0.0',
            contentMd: '# Safe Patch\nKeep changes scoped.\n'
          }
        ]
      },
      mountedExperiences: [
        {
          id: 'exp_combo_fail_1',
          title: 'Clean runtime even when subprocess crashes',
          rootCause: 'Failed runs skipped cleanup outside finally block.',
          solution: 'Always unmount .aifc-runtime inside finally and session termination.',
          pitfalls: ['Verify zero residue on non-zero exit'],
          tags: ['reliability'],
          score: 0.97
        }
      ],
      command:
        'test -f "$AIFC_MCP_CONFIG_PATH" && test -f "$AIFC_SKILLS_DIR/safe-patch/SKILL.md" && test -f "$AIFC_EXPERIENCE_PATH" && printf "combo-ok:%s\\n" "$AIFC_EXPERIENCE_IDS" && exit 7',
      sandboxPolicy: createDefaultSandboxPolicy(wtExp)
    })
    expect(comboFailExec.ok).toBe(true)

    await vi.waitFor(() => expect(hasEvt('dispatch.failed', 'dsp_exp_combo_fail')).toBe(true))
    expect(existsSync(path.join(wtExp, AIFC_RUNTIME_DIRNAME))).toBe(false)
    expect(logsFor('dsp_exp_combo_fail')).toContain('combo-ok:exp_combo_fail_1')

    const comboFailed = gateway.events.find(
      (e): e is NodeEventFrame<'dispatch.failed'> =>
        e.event === 'dispatch.failed' && e.data.dispatchId === 'dsp_exp_combo_fail'
    )
    expect(comboFailed?.data).toMatchObject({
      dispatchId: 'dsp_exp_combo_fail',
      reason: 'process_exited',
      exitCode: 7
    })

    const cleanupRes = await gateway.callRpc('worktree.cleanup', {
      repoRoot: allowedRepo,
      worktreePath: wtExp,
      branchName: 'wt/p2-exp-mount',
      force: true
    })
    expect(cleanupRes).toMatchObject({ ok: true, result: { cleaned: true } })
    expect(existsSync(wtExp)).toBe(false)
  })
})
