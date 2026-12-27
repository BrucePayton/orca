import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runProcess } from '@orca/process-host'
import * as procTree from '@orca/process-host/process-tree-termination'
import { isEphemeralRuntimePath, unmountDispatchAssets } from './asset-mounter'
import type * as proto from './protocol'
import { isPathWithinRoot, resolveCanonicalPath } from './sandbox'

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

const wtErr = (c: string, m: string): WorktreeOperationError => new WorktreeOperationError(c, m)
const UNSAFE_BRANCH_RE = /^(?:[-@/]|.*(?:\.\.|\/\/|@\{|\.lock$|[/.]$))|[\0-\x20\x7f~^:?*[\\]/
const BAD_REF_RE = /\.\.|@\{|[\0-\x20\x7f~^:?*[\\]/
const splitTrim = (t: string): string[] =>
  t
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)

export function validateGitBranchName(branchName: string): void {
  if (!branchName || branchName.trim() !== branchName || UNSAFE_BRANCH_RE.test(branchName)) {
    throw wtErr('INVALID_BRANCH_NAME', `Invalid or unsafe git branch name: ${branchName}`)
  }
}

export function validateGitBaseRef(ref: string): void {
  if (!ref || ref.trim() !== ref || ref.startsWith('-') || BAD_REF_RE.test(ref)) {
    throw wtErr('INVALID_BASE_REF', `Invalid git baseRef: ${ref}`)
  }
}

function sanitizeWorktreeDirName(dispatchId: string): string {
  const t = dispatchId.trim()
  const safe = t.replace(/[^A-Za-z0-9._-]/g, '_')
  if (!t || /[/\\]|\.\./.test(t) || !safe || safe === '.' || safe === '..') {
    throw wtErr('INVALID_DISPATCH_ID', `Unsafe dispatchId: ${dispatchId}`)
  }
  return safe
}

const tryGit = (cwd: string, args: readonly string[], timeoutMs = 60_000) =>
  runProcess({ program: 'git', args, cwd, timeoutMs })

async function execGit(cwd: string, args: readonly string[]): Promise<string> {
  const res = await tryGit(cwd, args)
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout || `git exited with code ${res.code}`).trim()
    throw wtErr('GIT_COMMAND_FAILED', `git ${args[0]} failed: ${detail}`)
  }
  return res.stdout.trim()
}

export function normalizeRepoWhitelist(repos: readonly string[], cwd = process.cwd()): string[] {
  const out = new Set<string>()
  for (const raw of repos) {
    const dir = path.resolve(cwd, raw)
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      throw wtErr('INVALID_REPO_ROOT', `Repository root does not exist: ${raw}`)
    }
    out.add(realpathSync(dir))
  }
  if (out.size === 0) {
    throw wtErr('MISSING_REPO_ROOT', 'At least one --repo <path> whitelist entry is required.')
  }
  return [...out]
}

async function abortMergeAndCollectConflicts(repo: string, baseSha: string): Promise<string[]> {
  const files = splitTrim((await tryGit(repo, ['diff', '--name-only', '--diff-filter=U'])).stdout)
  if ((await tryGit(repo, ['merge', '--abort'], 30_000)).code !== 0) {
    await tryGit(repo, ['reset', '--merge', baseSha], 30_000)
  }
  const gitDir = (await tryGit(repo, ['rev-parse', '--git-dir'], 15_000)).stdout.trim()
  if (gitDir) {
    rmSync(path.resolve(repo, gitDir, 'SQUASH_MSG'), { force: true })
  }
  return files.sort()
}

type MergeOpts = { allowedRepoRoots?: ReadonlySet<string>; managedRecord?: ManagedWorktreeRecord }

export async function mergeWorktree(
  p: proto.WorktreeMergeParams,
  opts?: MergeOpts
): Promise<proto.WorktreeMergeResult> {
  const repo = existsSync(p.repoRoot) ? realpathSync(p.repoRoot) : ''
  if (!repo || (opts?.allowedRepoRoots && !opts.allowedRepoRoots.has(repo))) {
    throw wtErr('REPO_NOT_ALLOWED', `Repository root is not in node whitelist: ${p.repoRoot}`)
  }
  validateGitBranchName(p.branchName)
  validateGitBaseRef(p.baseRef)
  const strategy = p.strategy ?? 'ff-only'
  if (strategy !== 'ff-only' && strategy !== 'squash') {
    throw wtErr('INVALID_MERGE_STRATEGY', `Unsupported merge strategy: ${String(strategy)}`)
  }
  const wt = resolveCanonicalPath(p.worktreePath)
  if (opts?.managedRecord) {
    if (opts.managedRecord.repoRoot !== repo) {
      throw wtErr('UNMANAGED_WORKTREE', `Worktree repo mismatch: ${p.worktreePath}`)
    }
  } else {
    const ls = splitTrim(await execGit(repo, ['worktree', 'list', '--porcelain']))
    if (!ls.some((l) => l.startsWith('worktree ') && resolveCanonicalPath(l.slice(9)) === wt)) {
      throw wtErr('UNMANAGED_WORKTREE', `Worktree does not belong to repoRoot: ${wt}`)
    }
  }
  if (existsSync(wt)) {
    unmountDispatchAssets(wt)
  }
  if ((await execGit(repo, ['status', '--porcelain', '--untracked-files=no'])).trim()) {
    throw wtErr('DIRTY_REPO_ROOT', `Target repository root has uncommitted changes: ${repo}`)
  }
  const cur = (await tryGit(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim()
  if (p.baseRef !== 'HEAD' && cur !== p.baseRef) {
    await execGit(repo, ['checkout', p.baseRef])
  }
  const baseSha = await execGit(repo, ['rev-parse', 'HEAD'])
  const tip = await execGit(repo, ['rev-parse', '--verify', `${p.branchName}^{commit}`])
  if (baseSha === tip) {
    return { merged: true, mergeCommitSha: baseSha }
  }
  if (strategy === 'ff-only') {
    if ((await tryGit(repo, ['merge-base', '--is-ancestor', baseSha, tip])).code === 0) {
      await execGit(repo, ['merge', '--ff-only', p.branchName])
      return { merged: true, mergeCommitSha: await execGit(repo, ['rev-parse', 'HEAD']) }
    }
    await tryGit(repo, ['merge', '--no-commit', '--no-ff', p.branchName])
    return { merged: false, conflictFiles: await abortMergeAndCollectConflicts(repo, baseSha) }
  }
  const sq = await tryGit(repo, ['merge', '--squash', p.branchName])
  const unmerged = (await tryGit(repo, ['diff', '--name-only', '--diff-filter=U'])).stdout.trim()
  if (sq.code !== 0 || unmerged.length > 0) {
    return { merged: false, conflictFiles: await abortMergeAndCollectConflicts(repo, baseSha) }
  }
  if ((await tryGit(repo, ['diff', '--cached', '--quiet'])).code !== 0) {
    const msg = p.commitMessage?.trim() || `feat(aifc): squash merge ${p.branchName}`
    await execGit(repo, ['commit', '-m', msg])
  }
  return { merged: true, mergeCommitSha: await execGit(repo, ['rev-parse', 'HEAD']) }
}

type WtMgrOpts = { allowedRepoRoots: readonly string[]; nodeId: string; worktreeBaseDir?: string }

export class AifcWorktreeManager {
  private readonly allowedRepoRoots: ReadonlySet<string>
  private readonly worktreeBaseDir: string
  private readonly managedByPath = new Map<string, ManagedWorktreeRecord>()

  constructor(opts: WtMgrOpts) {
    this.allowedRepoRoots = new Set(opts.allowedRepoRoots.map((r) => realpathSync(r)))
    const safeNode = opts.nodeId.replace(/[^A-Za-z0-9._-]/g, '_')
    const base = opts.worktreeBaseDir ?? path.join(tmpdir(), 'aifc-worktrees', safeNode)
    mkdirSync(base, { recursive: true })
    this.worktreeBaseDir = realpathSync(base)
  }

  getManagedRecord(worktreePath: string): ManagedWorktreeRecord | undefined {
    return this.managedByPath.get(resolveCanonicalPath(worktreePath))
  }

  isAuthorizedWorktreeOrRepo(targetPath: string): boolean {
    const c = resolveCanonicalPath(targetPath)
    return this.managedByPath.has(c) || this.allowedRepoRoots.has(c)
  }

  private assertAuthorizedRepoRoot(repoRoot: string): string {
    const c = existsSync(repoRoot) ? realpathSync(repoRoot) : ''
    if (!c || !this.allowedRepoRoots.has(c)) {
      throw wtErr('REPO_NOT_ALLOWED', `Repository root is not in node whitelist: ${repoRoot}`)
    }
    return c
  }

  private requireManaged(repoRoot: string, rawWt: string): [string, string, ManagedWorktreeRecord] {
    const repo = this.assertAuthorizedRepoRoot(repoRoot)
    const wt = resolveCanonicalPath(rawWt)
    const rec = this.managedByPath.get(wt)
    if (!rec || rec.repoRoot !== repo || !isPathWithinRoot(wt, this.worktreeBaseDir)) {
      throw wtErr('UNMANAGED_WORKTREE', `Refusing operation on unmanaged worktree: ${rawWt}`)
    }
    return [repo, wt, rec]
  }

  async provision(p: proto.WorktreeProvisionParams): Promise<proto.WorktreeProvisionResult> {
    const repoRoot = this.assertAuthorizedRepoRoot(p.repoRoot)
    validateGitBranchName(p.branchName)
    validateGitBaseRef(p.baseRef)
    const rawTarget = path.join(this.worktreeBaseDir, sanitizeWorktreeDirName(p.dispatchId))
    if (!isPathWithinRoot(rawTarget, this.worktreeBaseDir) || rawTarget === this.worktreeBaseDir) {
      throw wtErr('WORKTREE_PATH_ESCAPED', `Worktree path escaped managed root: ${rawTarget}`)
    }
    if (existsSync(rawTarget)) {
      throw wtErr('WORKTREE_ALREADY_EXISTS', `Worktree already exists: ${rawTarget}`)
    }
    await execGit(repoRoot, ['worktree', 'add', '-b', p.branchName, rawTarget, p.baseRef])
    const wt = realpathSync(rawTarget)
    const headSha = await execGit(wt, ['rev-parse', 'HEAD'])
    const rec = { dispatchId: p.dispatchId, repoRoot, worktreePath: wt }
    this.managedByPath.set(wt, { ...rec, branchName: p.branchName, baseHeadSha: headSha })
    return { worktreePath: wt, branchName: p.branchName, headSha }
  }

  merge(params: proto.WorktreeMergeParams): Promise<proto.WorktreeMergeResult> {
    const [, , rec] = this.requireManaged(params.repoRoot, params.worktreePath)
    return mergeWorktree(params, { allowedRepoRoots: this.allowedRepoRoots, managedRecord: rec })
  }

  async cleanup(p: proto.WorktreeCleanupParams): Promise<proto.WorktreeCleanupResult> {
    const [repo, wt, rec] = this.requireManaged(p.repoRoot, p.worktreePath)
    if (existsSync(wt)) {
      unmountDispatchAssets(wt)
      const rm = p.force ? ['worktree', 'remove', '--force', wt] : ['worktree', 'remove', wt]
      const forceRm = ['worktree', 'remove', '--force', wt]
      if ((await tryGit(repo, rm)).code !== 0 && (await tryGit(repo, forceRm)).code !== 0) {
        rmSync(wt, { recursive: true, force: true })
      }
    }
    await execGit(repo, ['worktree', 'prune'])
    const branch = p.branchName || rec.branchName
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
  base?: string
): Promise<WorktreeGitState> {
  const commitSha = await execGit(wt, ['rev-parse', 'HEAD'])
  const files = new Set<string>()
  const add = (r: string): void => {
    const f = r.trim()
    if (f && !isEphemeralRuntimePath(f)) {
      files.add(f)
    }
  }
  const addDiff = async (spec: string) =>
    splitTrim((await tryGit(wt, ['diff', '--name-only', spec], 30_000)).stdout).forEach(add)
  if (base && base !== commitSha) {
    await addDiff(`${base}..HEAD`)
  }
  await addDiff('HEAD')
  const st = await tryGit(wt, ['status', '--porcelain', '-uall'], 30_000)
  for (const line of st.code === 0 ? st.stdout.split(/\r?\n/) : []) {
    if (line.length > 3) {
      const raw = line.slice(3).trim()
      const idx = raw.indexOf(' -> ')
      add(idx === -1 ? raw : raw.slice(idx + 4))
    }
  }
  return { commitSha, changedFiles: [...files].sort() }
}

export function isWorktreeProcessAlive(child: ChildProcess | null): boolean {
  if (!child || procTree.childProcessHasExited(child) || !child.pid || child.pid <= 0) {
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
  if (child && !procTree.childProcessHasExited(child)) {
    await procTree.signalProcessTree(child, 'SIGTERM').catch(() => false)
    if (!procTree.childProcessHasExited(child)) {
      await procTree.forceTerminateProcessTree(child).catch(() => false)
      try {
        child.kill('SIGKILL')
      } catch {}
    }
  }
}
