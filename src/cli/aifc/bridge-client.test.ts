import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { AifcNodeBridgeClient } from './bridge-client'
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
  execFileSync('git', ['config', 'user.email', 'test@orca.local'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Orca Test'], { cwd: repoDir })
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
    tempRoot = mkdtempSync(path.join(tmpdir(), 'orca-aifc-bridge-test-'))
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

  it('parses CLI flags and validates required --gateway, --token, and --repo arguments', () => {
    expect(parseAifcCliArgs(['--help'], tempRoot)).toEqual({ kind: 'help' })
    expect(parseAifcCliArgs(['bridge', '--help'], tempRoot)).toEqual({ kind: 'help' })

    const missingRepo = parseAifcCliArgs(
      ['bridge', '--gateway', 'ws://127.0.0.1:3001/ws/node-bridge', '--token', 'tok'],
      tempRoot
    )
    expect(missingRepo.kind).toBe('error')

    const valid = parseAifcCliArgs(
      [
        'bridge',
        '--gateway',
        'ws://127.0.0.1:3001/ws/node-bridge',
        '--token',
        'secret-tok',
        '--node-id',
        'orca-node-1',
        '--repo',
        allowedRepo,
        '--tenant-id',
        'tenant-abc',
        '--max-slots',
        '2',
        '--sandbox',
        'process-guarded'
      ],
      tempRoot
    )
    expect(valid).toMatchObject({
      kind: 'bridge',
      options: {
        nodeId: 'orca-node-1',
        tenantId: 'tenant-abc',
        maxSlots: 2,
        sandboxBackend: 'process-guarded',
        repoRoots: [allowedRepo]
      }
    })
  })

  it('registers on connect, emits heartbeats, and reconnects with backoff after socket drop', async () => {
    gateway = await startMockGateway(35)
    client = new AifcNodeBridgeClient({
      gatewayUrl: gateway.url,
      token: 'node-token-1',
      nodeId: 'orca-test-node',
      tenantId: 'tenant-001',
      repoRoots: [allowedRepo],
      maxSlots: 2,
      sandboxBackend: 'process-guarded',
      worktreeBaseDir,
      reconnectInitialDelayMs: 30,
      reconnectMaxDelayMs: 120
    })
    client.start()

    await vi.waitFor(() => {
      expect(gateway?.registers.length).toBe(1)
      expect(gateway?.heartbeats.length).toBeGreaterThanOrEqual(1)
    })

    const reg = gateway.registers[0]
    expect(reg?.hostType).toBe('orca')
    expect(reg?.token).toBe('node-token-1')
    expect(reg?.nodeId).toBe('orca-test-node')
    expect(reg?.tenantId).toBe('tenant-001')
    expect(reg?.repoRoots).toEqual([realpathSync(allowedRepo)])
    expect(reg?.capabilities.maxConcurrentSlots).toBe(2)

    const hb = gateway.heartbeats[0]
    expect(hb?.activeSlots).toBe(0)
    expect(hb?.maxSlots).toBe(2)
    expect(hb?.status).toBe('idle')

    gateway.dropActiveSocket()
    await vi.waitFor(() => {
      expect(gateway?.registers.length).toBe(2)
    })
  })

  it('enforces repoRoot whitelist on worktree.provision, executes in worktree, streams logs, and cleans up', async () => {
    gateway = await startMockGateway(200)
    client = new AifcNodeBridgeClient({
      gatewayUrl: gateway.url,
      token: 'node-token-2',
      nodeId: 'orca-wt-node',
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

    const unsafeBranch = await gateway.callRpc('worktree.provision', {
      dispatchId: 'dsp_bad_branch',
      repoRoot: allowedRepo,
      baseRef: 'HEAD',
      branchName: '../escape',
      mode: 'new-child'
    })
    expect(unsafeBranch.ok).toBe(false)

    const provisioned = await gateway.callRpc('worktree.provision', {
      dispatchId: 'dsp_ok_1',
      repoRoot: allowedRepo,
      baseRef: 'HEAD',
      branchName: 'wt/p0-task-1',
      mode: 'new-child'
    })
    expect(provisioned.ok).toBe(true)
    if (!provisioned.ok) {
      throw new Error(`Expected provision to succeed: ${provisioned.error.message}`)
    }
    expect(provisioned.result.headSha).toBe(initialSha)
    expect(existsSync(provisioned.result.worktreePath)).toBe(true)

    const execRes = await gateway.callRpc('dispatch.execute', {
      dispatchId: 'dsp_ok_1',
      runId: 'run_1',
      taskId: 'task_1',
      worktreePath: provisioned.result.worktreePath,
      dialect: 'gemini',
      prompt: 'Create and commit result.txt',
      command:
        'printf "hello-stream\\n" && printf "created\\n" > result.txt && git add result.txt && git commit -qm "feat: add result"',
      sandboxPolicy: createDefaultSandboxPolicy(provisioned.result.worktreePath)
    })
    expect(execRes.ok).toBe(true)

    await vi.waitFor(() => {
      expect(
        gateway?.events.some(
          (e) => e.event === 'dispatch.completed' && e.data.dispatchId === 'dsp_ok_1'
        )
      ).toBe(true)
    })

    const logs = gateway.events.filter(
      (e): e is NodeEventFrame<'dispatch.log'> =>
        e.event === 'dispatch.log' && e.data.dispatchId === 'dsp_ok_1'
    )
    expect(logs.length).toBeGreaterThanOrEqual(1)
    expect(logs.map((l) => l.data.chunk).join('')).toContain('hello-stream')
    expect(logs[0]?.data.seq).toBe(1)

    const completed = gateway.events.find(
      (e): e is NodeEventFrame<'dispatch.completed'> =>
        e.event === 'dispatch.completed' && e.data.dispatchId === 'dsp_ok_1'
    )
    expect(completed?.data.commitSha).not.toBe(initialSha)
    expect(completed?.data.commitSha).toMatch(/^[0-9a-f]{40}$/)
    expect(completed?.data.changedFiles).toEqual(['result.txt'])
    expect(completed?.data.gatePassed).toBe(true)

    const cleanupRes = await gateway.callRpc('worktree.cleanup', {
      repoRoot: allowedRepo,
      worktreePath: provisioned.result.worktreePath,
      branchName: 'wt/p0-task-1',
      force: true
    })
    expect(cleanupRes).toMatchObject({ ok: true, result: { cleaned: true } })
    expect(existsSync(provisioned.result.worktreePath)).toBe(false)
  })

  it('enforces maxSlots concurrency limits, probes liveness, cancels active runs, and reports sandbox_blocked', async () => {
    gateway = await startMockGateway(200)
    client = new AifcNodeBridgeClient({
      gatewayUrl: gateway.url,
      token: 'node-token-3',
      nodeId: 'orca-slot-node',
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
  })
})
