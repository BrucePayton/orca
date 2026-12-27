import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { spawnProcess } from '@orca/process-host'
import { createDefaultSandboxPolicy, isSandboxBackend } from './protocol'
import type * as proto from './protocol'
import * as sbMod from './sandbox'

export const AIFC_RUNTIME_DIRNAME = '.aifc-runtime' as const
export const AIFC_EXPERIENCE_FILENAME = 'EXPERIENCE.md' as const

type RuntimeBase = { mounted: boolean; runtimeDir: string; cleanup: () => void }
type RuntimeAssets = { mcpConfigPath?: string; skillsDir?: string; skillFiles: string[] }
type RuntimeExp = { experiencePath?: string; experienceIds: string[] }
type RuntimeEnv = { envOverrides: Record<string, string> }
export type MountedRuntimeContext = RuntimeBase & RuntimeAssets & RuntimeExp & RuntimeEnv

type PlanFields = { wt: string; policy: proto.SandboxPolicy; sb: proto.SandboxBackend; cmd: string }
export type ValidDispatchPlan = { ok: true } & PlanFields
export type DispatchExecutionPlan =
  | ValidDispatchPlan
  | { ok: false; detail: string; sb: proto.SandboxBackend }

const ENV_REF_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const write600 = (f: string, text: string): void =>
  writeFileSync(f, text, { encoding: 'utf8', mode: 0o600 })
const trimList = (items?: readonly string[]): string[] =>
  (items ?? []).map((s) => s.trim()).filter(Boolean)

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

const cleanSlug = (raw: string): string =>
  raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')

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
  const wt = sbMod.resolveCanonicalPath(worktreePath)
  const runtimeDir = path.join(wt, AIFC_RUNTIME_DIRNAME)
  if (sbMod.isPathWithinRoot(runtimeDir, wt) && runtimeDir !== wt && existsSync(runtimeDir)) {
    rmSync(runtimeDir, { recursive: true, force: true })
  }
}

type MaterializedMcpServerEntry = Omit<proto.MountedMcpAsset, 'envRefs'> & { envRefs: string[] }
type SkillAsset = proto.MountedSkillAsset
type ExpItem = proto.MountedExperienceItem

function buildMcpServersPayload(servers: readonly proto.MountedMcpAsset[]) {
  const mcpServers: Record<string, MaterializedMcpServerEntry> = {}
  const list = servers.map((srv) => {
    const envRefs = sanitizeEnvRefNames(srv.envRefs)
    const entry = srv.args ? { ...srv, args: [...srv.args], envRefs } : { ...srv, envRefs }
    const baseKey = cleanSlug(srv.name) || cleanSlug(srv.id) || 'mcp-server'
    const key = Object.hasOwn(mcpServers, baseKey)
      ? `${cleanSlug(srv.namespace) || 'ns'}--${baseKey}`
      : baseKey
    mcpServers[key] = entry
    return entry
  })
  return { mcpServers, servers: list }
}

function writeMountedSkills(skillsDir: string, skills: readonly SkillAsset[]): string[] {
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
    if (!sbMod.isPathWithinRoot(skillDir, skillsDir) || skillDir === skillsDir) {
      throw new Error(`Refusing to materialize skill outside runtime directory: ${skill.name}`)
    }
    mkdirSync(skillDir, { recursive: true, mode: 0o700 })
    const skillFile = path.join(skillDir, 'SKILL.md')
    write600(skillFile, skill.contentMd)
    written.push(skillFile)
  }
  return written
}

function collectExperienceIds(experiences: readonly ExpItem[]): string[] {
  const seen = new Set<string>()
  for (const exp of experiences) {
    const cleanId = exp.id.replace(/[\r\n,]+/g, '').trim()
    if (cleanId) {
      seen.add(cleanId)
    }
  }
  return [...seen]
}

export function renderExperienceMarkdown(experiences: readonly ExpItem[]): string {
  const lines = [
    '# AIFC Historical Experience Playbook (Anti-Pitfalls)',
    '',
    '> Ephemeral per-dispatch anti-pitfall guide. Automatically removed after task execution.'
  ]
  experiences.forEach((exp, i) => {
    const id = exp.id.trim() || `exp_${i + 1}`
    const title = exp.title.trim() || 'Untitled Experience'
    const hasScore = typeof exp.score === 'number' && Number.isFinite(exp.score)
    const score = hasScore ? String(Number((exp.score ?? 0).toFixed(4))) : 'N/A'
    const tags = trimList(exp.tags)
    const tagsText = tags.length > 0 ? tags.map((t) => `\`${t}\``).join(', ') : 'none'
    const pitfalls = trimList(exp.pitfalls)
    lines.push(
      '',
      `## ${i + 1}. [${id}] ${title}`,
      '',
      `- **ID**: \`${id}\``,
      `- **Score**: ${score}`,
      `- **Tags**: ${tagsText}`,
      `- **Root Cause**: ${exp.rootCause.trim() || 'N/A'}`,
      `- **Solution**: ${exp.solution.trim() || 'N/A'}`,
      ...(pitfalls.length > 0
        ? ['- **Pitfalls**:', ...pitfalls.map((p) => `  - ${p}`)]
        : ['- **Pitfalls**: None'])
    )
  })
  return `${lines.join('\n')}\n`
}

export function mountDispatchAssets(
  worktreePath: string,
  assets?: proto.MountedDispatchAssets,
  experiences?: readonly ExpItem[]
): MountedRuntimeContext {
  const wt = sbMod.resolveCanonicalPath(worktreePath)
  const runtimeDir = path.join(wt, AIFC_RUNTIME_DIRNAME)
  if (!sbMod.isPathWithinRoot(runtimeDir, wt) || runtimeDir === wt) {
    throw new Error(`Invalid runtime asset directory for worktree: ${worktreePath}`)
  }
  const cleanup = (): void => unmountDispatchAssets(wt)
  const mcpList = assets?.mcpServers ?? []
  const skillList = assets?.skills ?? []
  const expList = experiences ?? []
  const [hasAssets, hasExp] = [mcpList.length > 0 || skillList.length > 0, expList.length > 0]
  const head = { mounted: hasAssets || hasExp, runtimeDir, cleanup }
  const lists: Pick<MountedRuntimeContext, 'skillFiles' | 'experienceIds'> = {
    skillFiles: [],
    experienceIds: []
  }
  const base: MountedRuntimeContext = { ...head, ...lists, envOverrides: {} }
  if (!base.mounted) {
    return base
  }
  unmountDispatchAssets(wt)
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 })
  write600(path.join(runtimeDir, '.gitignore'), '*\n')
  if (hasAssets) {
    base.skillsDir = path.join(runtimeDir, 'skills')
    mkdirSync(base.skillsDir, { recursive: true, mode: 0o700 })
    base.mcpConfigPath = path.join(runtimeDir, 'mcp-servers.json')
    write600(base.mcpConfigPath, `${JSON.stringify(buildMcpServersPayload(mcpList), null, 2)}\n`)
    base.skillFiles = writeMountedSkills(base.skillsDir, skillList)
    base.envOverrides.AIFC_MCP_CONFIG_PATH = base.mcpConfigPath
    base.envOverrides.AIFC_SKILLS_DIR = base.skillsDir
  }
  if (hasExp) {
    base.experienceIds = collectExperienceIds(expList)
    base.experiencePath = path.join(runtimeDir, AIFC_EXPERIENCE_FILENAME)
    write600(base.experiencePath, renderExperienceMarkdown(expList))
    base.envOverrides.AIFC_EXPERIENCE_PATH = base.experiencePath
    base.envOverrides.AIFC_EXPERIENCE_IDS = base.experienceIds.join(',')
  }
  return base
}

export function prepareDispatchExecutionPlan(
  p: proto.DispatchExecuteParams,
  defSb: 'seatbelt' | 'process-guarded',
  isAuthorized: (wt: string) => boolean,
  fallbackCmd: string
): DispatchExecutionPlan {
  const rawSb = isSandboxBackend(p.sandboxPolicy?.backend) ? p.sandboxPolicy.backend : defSb
  const backend: proto.SandboxBackend = defSb === 'process-guarded' ? 'process-guarded' : rawSb
  const wt = sbMod.resolveCanonicalPath(p.worktreePath)
  const policy = createDefaultSandboxPolicy(wt, { ...p.sandboxPolicy, backend })
  const sb = sbMod.resolveEffectiveSandboxBackend(policy.backend)
  if (!isAuthorized(wt)) {
    const detail = `Unauthorized worktreePath outside whitelist: ${p.worktreePath}`
    return { ok: false, detail, sb }
  }
  const hasCmd = typeof p.command === 'string'
  const mainChk = sbMod.validateCommandPolicy(hasCmd ? (p.command ?? '') : p.prompt, wt, policy)
  if (!mainChk.allowed) {
    return { ok: false, detail: mainChk.reason, sb }
  }
  if (p.gateCommand) {
    const gateChk = sbMod.validateCommandPolicy(p.gateCommand, wt, policy)
    if (!gateChk.allowed) {
      return { ok: false, detail: gateChk.reason, sb }
    }
  }
  return { ok: true, wt, policy, sb, cmd: hasCmd ? (p.command ?? '') : fallbackCmd }
}

type StepOut = { code: number | null; stderr: string; err?: string }

function execStep(
  cmd: string,
  cwd: string,
  policy: proto.SandboxPolicy,
  baseEnv: NodeJS.ProcessEnv,
  onChild: (c: ChildProcess) => void,
  onChunk: (stream: proto.DispatchLogStream, text: string) => void
): Promise<StepOut> {
  const prep = sbMod.prepareSandboxedCommand(cmd, cwd, policy)
  return new Promise((resolve) => {
    const stdio: ['ignore', 'pipe', 'pipe'] = ['ignore', 'pipe', 'pipe']
    const env = { ...baseEnv, ...prep.envOverrides }
    const detached = process.platform !== 'win32'
    const { program, args } = prep
    const child = spawnProcess({ program, args, cwd, env, stdio, detached })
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

type GateOut = { gatePassed: boolean; exitCode: number; maxMs: number }
export type MountedStepsResult = GateOut & { main: StepOut }
type ChildCb = (c: ChildProcess) => void
type RunCbs = { onChild: ChildCb; onTimeout: () => void; isStopped: () => boolean }
type RunMeta = { nodeId: string; onLog: (data: proto.DispatchLogEventData) => void }
type RunBody = { params: proto.DispatchExecuteParams; plan: ValidDispatchPlan }
type RunStepsOpts = RunCbs & RunMeta & RunBody
const MOUNT_SUFFIXES = ['MCP_CONFIG_PATH', 'SKILLS_DIR', 'EXPERIENCE_PATH', 'EXPERIENCE_IDS']

export async function runMountedDispatchSteps(opts: RunStepsOpts): Promise<MountedStepsResult> {
  const { params: p, plan: pl } = opts
  const mounted = mountDispatchAssets(pl.wt, p.mountedAssets, p.mountedExperiences)
  const baseEnv: NodeJS.ProcessEnv = { ...process.env }
  for (const suffix of MOUNT_SUFFIXES) {
    delete baseEnv[`AIFC_${suffix}`]
  }
  const a = { AIFC_BACKGROUND_LAUNCH: '1', AIFC_DISPATCH_ID: p.dispatchId, AIFC_RUN_ID: p.runId }
  const b = { AIFC_TASK_ID: p.taskId, AIFC_DIALECT: p.dialect, AIFC_PROMPT: p.prompt }
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...a, ...b, ...mounted.envOverrides }
  let seq = 0
  const head = { dispatchId: p.dispatchId, runId: p.runId, taskId: p.taskId, nodeId: opts.nodeId }
  const onChunk = (stream: proto.DispatchLogStream, chunk: string): void =>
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
