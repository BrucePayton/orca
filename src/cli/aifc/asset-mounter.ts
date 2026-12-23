import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { spawnProcess } from '@orca/process-host'
import {
  createDefaultSandboxPolicy,
  isSandboxBackend,
  type DispatchExecuteParams,
  type DispatchLogEventData,
  type DispatchLogStream,
  type MountedDispatchAssets,
  type MountedMcpAsset,
  type MountedSkillAsset,
  type SandboxBackend,
  type SandboxPolicy
} from './protocol'
import {
  isPathWithinRoot,
  prepareSandboxedCommand,
  resolveCanonicalPath,
  resolveEffectiveSandboxBackend,
  validateCommandPolicy
} from './sandbox'

export const AIFC_RUNTIME_DIRNAME = '.aifc-runtime' as const

export type MountedRuntimeContext = {
  mounted: boolean
  runtimeDir: string
  mcpConfigPath?: string
  skillsDir?: string
  skillFiles: string[]
  envOverrides: Record<string, string>
  cleanup: () => void
}

export type ValidDispatchPlan = {
  ok: true
  wt: string
  policy: SandboxPolicy
  sb: SandboxBackend
  cmd: string
}
export type DispatchExecutionPlan =
  | ValidDispatchPlan
  | { ok: false; detail: string; sb: SandboxBackend }

const ENV_REF_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export function sanitizeEnvRefNames(envRefs: readonly string[]): string[] {
  const seen = new Set<string>()
  for (const raw of envRefs) {
    const trimmed = raw.trim()
    const eqIndex = trimmed.indexOf('=')
    const candidate = (eqIndex === -1 ? trimmed : trimmed.slice(0, eqIndex)).trim()
    if (candidate && ENV_REF_NAME_RE.test(candidate)) {
      seen.add(candidate)
    }
  }
  return [...seen]
}

function cleanSlug(raw: string): string {
  return raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
}

export function sanitizeSkillDirName(name: string, fallbackId = 'skill'): string {
  const primary = cleanSlug(name)
  if (primary && primary !== '.' && primary !== '..') {
    return primary
  }
  const fallback = cleanSlug(fallbackId)
  return fallback && fallback !== '.' && fallback !== '..' ? fallback : 'skill'
}

export function isEphemeralRuntimePath(relativePath: string): boolean {
  const normalized = relativePath.trim().replaceAll('\\', '/').replace(/^\.\//, '')
  return normalized === AIFC_RUNTIME_DIRNAME || normalized.startsWith(`${AIFC_RUNTIME_DIRNAME}/`)
}

export function unmountDispatchAssets(worktreePath: string): void {
  const wt = resolveCanonicalPath(worktreePath)
  const runtimeDir = path.join(wt, AIFC_RUNTIME_DIRNAME)
  if (isPathWithinRoot(runtimeDir, wt) && runtimeDir !== wt && existsSync(runtimeDir)) {
    rmSync(runtimeDir, { recursive: true, force: true })
  }
}

type MaterializedMcpServerEntry = {
  id: string
  namespace: string
  name: string
  version: string
  transport: MountedMcpAsset['transport']
  command?: string
  args?: string[]
  url?: string
  envRefs: string[]
}

function buildMcpServersPayload(servers: readonly MountedMcpAsset[]) {
  const mcpServers: Record<string, MaterializedMcpServerEntry> = {}
  const list: MaterializedMcpServerEntry[] = []
  for (const srv of servers) {
    const entry: MaterializedMcpServerEntry = {
      id: srv.id,
      namespace: srv.namespace,
      name: srv.name,
      version: srv.version,
      transport: srv.transport,
      ...(srv.command ? { command: srv.command } : {}),
      ...(srv.args ? { args: [...srv.args] } : {}),
      ...(srv.url ? { url: srv.url } : {}),
      envRefs: sanitizeEnvRefNames(srv.envRefs)
    }
    const baseKey = cleanSlug(srv.name) || cleanSlug(srv.id) || 'mcp-server'
    const key = Object.hasOwn(mcpServers, baseKey)
      ? `${cleanSlug(srv.namespace) || 'ns'}--${baseKey}`
      : baseKey
    mcpServers[key] = entry
    list.push(entry)
  }
  return { mcpServers, servers: list }
}

function writeMountedSkills(skillsDir: string, skills: readonly MountedSkillAsset[]): string[] {
  const usedDirs = new Set<string>()
  const written: string[] = []
  for (let i = 0; i < skills.length; i += 1) {
    const skill = skills[i]
    if (!skill) {
      continue
    }
    const baseDirName = sanitizeSkillDirName(skill.name, skill.id)
    let dirName = baseDirName
    if (usedDirs.has(dirName)) {
      const nsPrefix = cleanSlug(skill.namespace)
      dirName = nsPrefix ? `${nsPrefix}--${baseDirName}` : `${baseDirName}-${i + 1}`
    }
    if (usedDirs.has(dirName)) {
      dirName = `${dirName}-${i + 1}`
    }
    usedDirs.add(dirName)
    const skillDir = path.join(skillsDir, dirName)
    if (!isPathWithinRoot(skillDir, skillsDir) || skillDir === skillsDir) {
      throw new Error(`Refusing to materialize skill outside runtime directory: ${skill.name}`)
    }
    mkdirSync(skillDir, { recursive: true, mode: 0o700 })
    const skillFile = path.join(skillDir, 'SKILL.md')
    writeFileSync(skillFile, skill.contentMd, { encoding: 'utf8', mode: 0o600 })
    written.push(skillFile)
  }
  return written
}

export function mountDispatchAssets(
  worktreePath: string,
  assets?: MountedDispatchAssets
): MountedRuntimeContext {
  const wt = resolveCanonicalPath(worktreePath)
  const runtimeDir = path.join(wt, AIFC_RUNTIME_DIRNAME)
  if (!isPathWithinRoot(runtimeDir, wt) || runtimeDir === wt) {
    throw new Error(`Invalid runtime asset directory for worktree: ${worktreePath}`)
  }
  const cleanup = (): void => unmountDispatchAssets(wt)
  const mcpList = assets?.mcpServers ?? []
  const skillList = assets?.skills ?? []
  if (mcpList.length === 0 && skillList.length === 0) {
    return { mounted: false, runtimeDir, skillFiles: [], envOverrides: {}, cleanup }
  }

  unmountDispatchAssets(wt)
  const skillsDir = path.join(runtimeDir, 'skills')
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 })
  writeFileSync(path.join(runtimeDir, '.gitignore'), '*\n', { encoding: 'utf8', mode: 0o600 })

  const mcpConfigPath = path.join(runtimeDir, 'mcp-servers.json')
  const jsonText = `${JSON.stringify(buildMcpServersPayload(mcpList), null, 2)}\n`
  writeFileSync(mcpConfigPath, jsonText, { encoding: 'utf8', mode: 0o600 })
  const skillFiles = writeMountedSkills(skillsDir, skillList)
  const envOverrides = { AIFC_MCP_CONFIG_PATH: mcpConfigPath, AIFC_SKILLS_DIR: skillsDir }
  return { mounted: true, runtimeDir, mcpConfigPath, skillsDir, skillFiles, envOverrides, cleanup }
}

export function prepareDispatchExecutionPlan(
  p: DispatchExecuteParams,
  defSb: 'seatbelt' | 'process-guarded',
  isAuthorized: (wt: string) => boolean,
  fallbackCmd: string
): DispatchExecutionPlan {
  const rawSb = isSandboxBackend(p.sandboxPolicy?.backend) ? p.sandboxPolicy.backend : defSb
  const backend: SandboxBackend = defSb === 'process-guarded' ? 'process-guarded' : rawSb
  const wt = resolveCanonicalPath(p.worktreePath)
  const policy = createDefaultSandboxPolicy(wt, { ...p.sandboxPolicy, backend })
  const sb = resolveEffectiveSandboxBackend(policy.backend)
  if (!isAuthorized(wt)) {
    return {
      ok: false,
      detail: `Unauthorized worktreePath outside whitelist: ${p.worktreePath}`,
      sb
    }
  }
  const hasCmd = typeof p.command === 'string'
  const mainChk = validateCommandPolicy(hasCmd ? (p.command ?? '') : p.prompt, wt, policy)
  if (!mainChk.allowed) {
    return { ok: false, detail: mainChk.reason, sb }
  }
  if (p.gateCommand) {
    const gateChk = validateCommandPolicy(p.gateCommand, wt, policy)
    if (!gateChk.allowed) {
      return { ok: false, detail: gateChk.reason, sb }
    }
  }
  return { ok: true, wt, policy, sb, cmd: hasCmd ? (p.command ?? '') : fallbackCmd }
}

function execStep(
  cmd: string,
  cwd: string,
  policy: SandboxPolicy,
  baseEnv: NodeJS.ProcessEnv,
  onChild: (c: ChildProcess) => void,
  onChunk: (stream: DispatchLogStream, text: string) => void
): Promise<{ code: number | null; stderr: string; err?: string }> {
  const prep = prepareSandboxedCommand(cmd, cwd, policy)
  return new Promise((resolve) => {
    const stdio: ['ignore', 'pipe', 'pipe'] = ['ignore', 'pipe', 'pipe']
    const env = { ...baseEnv, ...prep.envOverrides }
    const detached = process.platform !== 'win32'
    const child = spawnProcess({
      program: prep.program,
      args: prep.args,
      cwd,
      env,
      stdio,
      detached
    })
    onChild(child)
    const errTail: string[] = []
    const str = (c: Buffer | string): string => (typeof c === 'string' ? c : c.toString('utf8'))
    child.stdout?.on('data', (c: Buffer | string) => onChunk('stdout', str(c)))
    child.stderr?.on('data', (c: Buffer | string) => {
      const t = str(c)
      onChunk('stderr', t)
      if (errTail.length < 16) {
        errTail.push(t)
      }
    })
    child.stdout?.on('error', () => {})
    child.stderr?.on('error', () => {})
    const done = (code: number | null, err?: string): void => {
      prep.cleanup()
      resolve({ code, stderr: errTail.join('').trim(), err })
    }
    child.once('error', (e) => done(null, e.message))
    child.once('close', (c) => done(c))
  })
}

type StepOut = { code: number | null; stderr: string; err?: string }
export type MountedStepsResult = {
  main: StepOut
  gatePassed: boolean
  exitCode: number
  maxMs: number
}

export async function runMountedDispatchSteps(opts: {
  params: DispatchExecuteParams
  plan: ValidDispatchPlan
  nodeId: string
  onChild: (c: ChildProcess) => void
  onLog: (data: DispatchLogEventData) => void
  onTimeout: () => void
  isStopped: () => boolean
}): Promise<MountedStepsResult> {
  const { params: p, plan: pl } = opts
  const mounted = mountDispatchAssets(pl.wt, p.mountedAssets)
  const a = { AIFC_BACKGROUND_LAUNCH: '1', AIFC_DISPATCH_ID: p.dispatchId, AIFC_RUN_ID: p.runId }
  const b = { AIFC_TASK_ID: p.taskId, AIFC_DIALECT: p.dialect, AIFC_PROMPT: p.prompt }
  const env: NodeJS.ProcessEnv = { ...process.env, ...a, ...b, ...mounted.envOverrides }
  let seq = 0
  const head = { dispatchId: p.dispatchId, runId: p.runId, taskId: p.taskId, nodeId: opts.nodeId }
  const onChunk = (stream: DispatchLogStream, chunk: string): void =>
    opts.onLog({ ...head, stream, chunk, seq: ++seq, ts: Date.now() })
  const maxMs = pl.policy.maxExecutionMs > 0 ? pl.policy.maxExecutionMs : 900_000
  const timer = setTimeout(opts.onTimeout, maxMs)
  timer.unref()
  try {
    const main = await execStep(pl.cmd, pl.wt, pl.policy, env, opts.onChild, onChunk)
    const runGate = !opts.isStopped() && !main.err && main.code === 0 && Boolean(p.gateCommand)
    const gate = runGate
      ? await execStep(p.gateCommand ?? '', pl.wt, pl.policy, env, opts.onChild, onChunk)
      : null
    const gatePassed = gate ? !gate.err && gate.code === 0 : true
    const exitCode = gatePassed ? 0 : gate?.code || 1
    return { main, gatePassed, exitCode, maxMs }
  } finally {
    clearTimeout(timer)
    mounted.cleanup()
  }
}
