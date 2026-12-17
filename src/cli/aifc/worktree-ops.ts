import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runProcess, spawnProcess } from '@orca/process-host'
import {
  childProcessHasExited,
  forceTerminateProcessTree,
  signalProcessTree
} from '@orca/process-host/process-tree-termination'
import type {
  DispatchLogStream,
  SandboxPolicy,
  WorktreeCleanupParams,
  WorktreeCleanupResult,
  WorktreeProvisionParams,
  WorktreeProvisionResult
} from './protocol'
import { isPathWithinRoot, prepareSandboxedCommand, resolveCanonicalPath } from './sandbox'

type ManagedRepoInfo = { dispatchId: string; repoRoot: string; worktreePath: string }
export type ManagedWorktreeRecord = ManagedRepoInfo & { branchName: string; baseHeadSha: string }
export type WorktreeGitState = { commitSha: string; changedFiles: string[] }

export class WorktreeOperationError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'WorktreeOperationError'
    this.code = code
  }
}

const UNSAFE_BRANCH_RE = /^(?:[-@/]|.*(?:\.\.|\/\/|@\{|\.lock$|[/.]$))|[\0-\x20\x7f~^:?*[\\]/

export function validateGitBranchName(branchName: string): void {
  if (!branchName || branchName.trim() !== branchName || UNSAFE_BRANCH_RE.test(branchName)) {
    throw new WorktreeOperationError(
      'INVALID_BRANCH_NAME',
      `Invalid or unsafe git branch name: ${branchName}`
    )
  }
}

export function validateGitBaseRef(baseRef: string): void {
  const bad =
    !baseRef ||
    baseRef.trim() !== baseRef ||
    baseRef.startsWith('-') ||
    /\.\.|@\{|[\0-\x20\x7f~^:?*[\\]/.test(baseRef)
  if (bad) {
    throw new WorktreeOperationError('INVALID_BASE_REF', `Invalid git baseRef: ${baseRef}`)
  }
}

function sanitizeWorktreeDirName(dispatchId: string): string {
  const t = dispatchId.trim()
  const safe = t.replace(/[^A-Za-z0-9._-]/g, '_')
  if (!t || /[/\\]|\.\./.test(t) || !safe || safe === '.' || safe === '..') {
    throw new WorktreeOperationError('INVALID_DISPATCH_ID', `Unsafe dispatchId: ${dispatchId}`)
  }
  return safe
}

const tryGit = (cwd: string, args: readonly string[], timeoutMs = 60_000) =>
  runProcess({ program: 'git', args, cwd, timeoutMs })

async function execGit(cwd: string, args: readonly string[]): Promise<string> {
  const res = await tryGit(cwd, args)
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout || `git exited with code ${res.code}`).trim()
    throw new WorktreeOperationError('GIT_COMMAND_FAILED', `git ${args[0]} failed: ${detail}`)
  }
  return res.stdout.trim()
}

export function normalizeRepoWhitelist(
  repoPaths: readonly string[],
  cwd = process.cwd()
): string[] {
  const normalized = new Set<string>()
  for (const raw of repoPaths) {
    const candidate = path.resolve(cwd, raw)
    if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
      throw new WorktreeOperationError(
        'INVALID_REPO_ROOT',
        `Repository root does not exist: ${raw}`
      )
    }
    normalized.add(realpathSync(candidate))
  }
  if (normalized.size === 0) {
    throw new WorktreeOperationError(
      'MISSING_REPO_ROOT',
      'At least one --repo <path> whitelist entry is required.'
    )
  }
  return [...normalized]
}

export class AifcWorktreeManager {
  private readonly allowedRepoRoots: ReadonlySet<string>
  private readonly worktreeBaseDir: string
  private readonly managedByPath = new Map<string, ManagedWorktreeRecord>()

  constructor(opts: {
    allowedRepoRoots: readonly string[]
    nodeId: string
    worktreeBaseDir?: string
  }) {
    this.allowedRepoRoots = new Set(opts.allowedRepoRoots.map((r) => realpathSync(r)))
    const safeNode = opts.nodeId.replace(/[^A-Za-z0-9._-]/g, '_')
    const base = opts.worktreeBaseDir ?? path.join(tmpdir(), 'orca-aifc-worktrees', safeNode)
    mkdirSync(base, { recursive: true })
    this.worktreeBaseDir = realpathSync(base)
  }

  getManagedRecord(worktreePath: string): ManagedWorktreeRecord | undefined {
    return this.managedByPath.get(resolveCanonicalPath(worktreePath))
  }

  isAuthorizedWorktreeOrRepo(targetPath: string): boolean {
    const canonical = resolveCanonicalPath(targetPath)
    return this.managedByPath.has(canonical) || this.allowedRepoRoots.has(canonical)
  }

  private assertAuthorizedRepoRoot(repoRoot: string): string {
    const canonical = existsSync(repoRoot) ? realpathSync(repoRoot) : ''
    if (!canonical || !this.allowedRepoRoots.has(canonical)) {
      throw new WorktreeOperationError(
        'REPO_NOT_ALLOWED',
        `Repository root is not in node whitelist: ${repoRoot}`
      )
    }
    return canonical
  }

  async provision(params: WorktreeProvisionParams): Promise<WorktreeProvisionResult> {
    const repoRoot = this.assertAuthorizedRepoRoot(params.repoRoot)
    validateGitBranchName(params.branchName)
    validateGitBaseRef(params.baseRef)
    const rawTarget = path.join(this.worktreeBaseDir, sanitizeWorktreeDirName(params.dispatchId))
    if (!isPathWithinRoot(rawTarget, this.worktreeBaseDir) || rawTarget === this.worktreeBaseDir) {
      throw new WorktreeOperationError(
        'WORKTREE_PATH_ESCAPED',
        `Worktree path escaped managed root: ${rawTarget}`
      )
    }
    if (existsSync(rawTarget)) {
      throw new WorktreeOperationError(
        'WORKTREE_ALREADY_EXISTS',
        `Worktree already exists: ${rawTarget}`
      )
    }
    await execGit(repoRoot, ['worktree', 'add', '-b', params.branchName, rawTarget, params.baseRef])
    const worktreePath = realpathSync(rawTarget)
    const headSha = await execGit(worktreePath, ['rev-parse', 'HEAD'])
    const rec = {
      dispatchId: params.dispatchId,
      repoRoot,
      worktreePath,
      branchName: params.branchName,
      baseHeadSha: headSha
    }
    this.managedByPath.set(worktreePath, rec)
    return { worktreePath, branchName: params.branchName, headSha }
  }

  async cleanup(params: WorktreeCleanupParams): Promise<WorktreeCleanupResult> {
    const repo = this.assertAuthorizedRepoRoot(params.repoRoot)
    const wt = resolveCanonicalPath(params.worktreePath)
    const rec = this.managedByPath.get(wt)
    if (!rec || rec.repoRoot !== repo || !isPathWithinRoot(wt, this.worktreeBaseDir)) {
      throw new WorktreeOperationError(
        'UNMANAGED_WORKTREE',
        `Refusing to clean unmanaged worktree: ${params.worktreePath}`
      )
    }
    if (existsSync(wt)) {
      const first = await tryGit(
        repo,
        params.force ? ['worktree', 'remove', '--force', wt] : ['worktree', 'remove', wt]
      )
      if (first.code !== 0) {
        const forced = await tryGit(repo, ['worktree', 'remove', '--force', wt])
        if (forced.code !== 0 && existsSync(wt)) {
          rmSync(wt, { recursive: true, force: true })
        }
      }
    }
    await execGit(repo, ['worktree', 'prune'])
    const branch = params.branchName || rec.branchName
    validateGitBranchName(branch)
    if (branch === rec.branchName && branch !== 'main' && branch !== 'master') {
      await tryGit(repo, ['branch', '-D', branch], 30_000)
    }
    this.managedByPath.delete(wt)
    return { cleaned: true }
  }
}

export async function collectWorktreeGitState(
  wt: string,
  baseSha?: string
): Promise<WorktreeGitState> {
  const commitSha = await execGit(wt, ['rev-parse', 'HEAD'])
  const files = new Set<string>()
  const addLines = (txt: string): void =>
    txt.split(/\r?\n/).forEach((l) => l.trim() && files.add(l.trim()))
  if (baseSha && baseSha !== commitSha) {
    const rev = await tryGit(wt, ['diff', '--name-only', `${baseSha}..HEAD`], 30_000)
    if (rev.code === 0) {
      addLines(rev.stdout)
    }
  }
  const diff = await tryGit(wt, ['diff', '--name-only', 'HEAD'], 30_000)
  if (diff.code === 0) {
    addLines(diff.stdout)
  }
  const st = await tryGit(wt, ['status', '--porcelain', '-uall'], 30_000)
  if (st.code === 0) {
    for (const line of st.stdout.split(/\r?\n/)) {
      if (line.length > 3) {
        const raw = line.slice(3).trim()
        const idx = raw.indexOf(' -> ')
        files.add(idx === -1 ? raw : raw.slice(idx + 4).trim())
      }
    }
  }
  return { commitSha, changedFiles: [...files].sort() }
}

export function isWorktreeProcessAlive(child: ChildProcess | null): boolean {
  if (!child || childProcessHasExited(child) || !child.pid || child.pid <= 0) {
    return false
  }
  try {
    process.kill(child.pid, 0)
    return true
  } catch (e) {
    return Boolean(e && typeof e === 'object' && 'code' in e && e.code === 'EPERM')
  }
}

export async function terminateWorktreeProcess(child: ChildProcess | null): Promise<void> {
  if (child && !childProcessHasExited(child)) {
    await signalProcessTree(child, 'SIGTERM').catch(() => false)
    if (!childProcessHasExited(child)) {
      await forceTerminateProcessTree(child).catch(() => false)
      try {
        child.kill('SIGKILL')
      } catch {}
    }
  }
}

export function execWorktreeSandboxedStep(
  command: string,
  cwd: string,
  policy: SandboxPolicy,
  baseEnv: NodeJS.ProcessEnv,
  onChild: (c: ChildProcess) => void,
  onChunk: (stream: DispatchLogStream, text: string) => void
): Promise<{ code: number | null; stderr: string; err?: string }> {
  const prep = prepareSandboxedCommand(command, cwd, policy)
  return new Promise((resolve) => {
    const env = { ...baseEnv, ...prep.envOverrides }
    const child = spawnProcess({
      program: prep.program,
      args: prep.args,
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32'
    })
    onChild(child)
    const errTail: string[] = []
    child.stdout?.on('data', (c: Buffer | string) =>
      onChunk('stdout', typeof c === 'string' ? c : c.toString('utf8'))
    )
    child.stderr?.on('data', (c: Buffer | string) => {
      const t = typeof c === 'string' ? c : c.toString('utf8')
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
