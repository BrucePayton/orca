import * as fs from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import {
  DEFAULT_BLOCKED_COMMAND_PATTERNS,
  DEFAULT_DENIED_READ_PATHS,
  type SandboxBackend,
  type SandboxPolicy
} from './protocol'

export const MACOS_SANDBOX_EXEC_PATH = '/usr/bin/sandbox-exec'
export type SandboxCheckResult = { allowed: true } | { allowed: false; reason: string }
export type SandboxEnvironment = {
  platform?: NodeJS.Platform
  homeDir?: string
  sandboxExecExists?: boolean
}
export type PreparedSandboxInvocation = {
  program: string
  args: string[]
  effectiveBackend: SandboxBackend
  envOverrides: Record<string, string>
  cleanup: () => void
}

export function expandUserPath(inputPath: string, home = homedir()): string {
  if (inputPath === '~') {
    return home
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(home, inputPath.slice(2))
  }
  return inputPath.replace(/^\$HOME(?=[/\\]|$)/, home).replace(/^\$\{HOME\}(?=[/\\]|$)/, home)
}

export function resolveCanonicalPath(target: string, baseDir?: string, home = homedir()): string {
  const expanded = expandUserPath(target.trim(), home)
  let cur = baseDir ? path.resolve(baseDir, expanded) : path.resolve(expanded)
  const pending: string[] = []
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur)
    if (parent === cur) {
      break
    }
    pending.unshift(path.basename(cur))
    cur = parent
  }
  const base = fs.existsSync(cur) ? fs.realpathSync(cur) : cur
  return pending.length > 0 ? path.join(base, ...pending) : base
}

export function isPathWithinRoot(candidatePath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, candidatePath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function expandVariants(entries: Iterable<string>, home: string): string[] {
  const out = new Set<string>()
  for (const e of entries) {
    if (e.trim()) {
      out.add(path.resolve(expandUserPath(e, home)))
      out.add(resolveCanonicalPath(e, undefined, home))
    }
  }
  return [...out]
}

const deniedPaths = (p: SandboxPolicy, h: string): string[] =>
  expandVariants([...DEFAULT_DENIED_READ_PATHS, ...p.deniedReadPaths], h)
const allowedRoots = (p: SandboxPolicy, h: string): string[] =>
  expandVariants(p.allowedWriteRoots, h)

export function validateReadPath(
  target: string,
  policy: SandboxPolicy,
  opts?: { baseDir?: string; homeDir?: string }
): SandboxCheckResult {
  const home = opts?.homeDir ?? homedir()
  const exp = expandUserPath(target, home)
  const raw = opts?.baseDir ? path.resolve(opts.baseDir, exp) : path.resolve(exp)
  const can = resolveCanonicalPath(target, opts?.baseDir, home)
  const hit = deniedPaths(policy, home).some(
    (d) => isPathWithinRoot(raw, d) || isPathWithinRoot(can, d)
  )
  return hit
    ? { allowed: false, reason: `Sandbox denied read access to protected path: ${target}` }
    : { allowed: true }
}

export function validateWritePath(
  target: string,
  policy: SandboxPolicy,
  opts?: { baseDir?: string; homeDir?: string }
): SandboxCheckResult {
  const rc = validateReadPath(target, policy, opts)
  if (!rc.allowed) {
    return rc
  }
  const home = opts?.homeDir ?? homedir()
  const exp = expandUserPath(target.trim(), home)
  const raw = opts?.baseDir ? path.resolve(opts.baseDir, exp) : path.resolve(exp)
  const can = resolveCanonicalPath(target, opts?.baseDir, home)
  if (opts?.baseDir && !path.isAbsolute(exp)) {
    if (!isPathWithinRoot(can, resolveCanonicalPath(opts.baseDir, undefined, home))) {
      return {
        allowed: false,
        reason: `Sandbox blocked path traversal escaping baseDir: ${target}`
      }
    }
  }
  for (const r of policy.allowedWriteRoots) {
    if (!r.trim() || r === '/tmp' || r === '/private/tmp') {
      continue
    }
    const rawR = path.resolve(expandUserPath(r, home))
    const canR = resolveCanonicalPath(r, undefined, home)
    if (
      (isPathWithinRoot(raw, rawR) || isPathWithinRoot(raw, canR)) &&
      !isPathWithinRoot(can, canR)
    ) {
      return { allowed: false, reason: `Sandbox blocked symlink escape outside root: ${target}` }
    }
  }
  const ok = can === '/dev/null' || allowedRoots(policy, home).some((r) => isPathWithinRoot(can, r))
  return ok
    ? { allowed: true }
    : { allowed: false, reason: `Sandbox blocked write outside allowedWriteRoots: ${target}` }
}

function findDeniedRef(cmd: string, policy: SandboxPolicy, home: string): string | null {
  for (const raw of new Set([...DEFAULT_DENIED_READ_PATHS, ...policy.deniedReadPaths])) {
    const t = raw.trim()
    if (!t) {
      continue
    }
    const needles = [t, expandUserPath(t, home), resolveCanonicalPath(t, undefined, home)]
    if (t.startsWith('~/')) {
      needles.push(`$HOME/${t.slice(2)}`, `\${HOME}/${t.slice(2)}`)
    }
    if (needles.some((n) => n.length > 0 && cmd.includes(n))) {
      return t
    }
  }
  return null
}

const TRAVERSAL_TOKEN_RE = /(?:^|[\s'"=<>])([^\s'"<>;&|()]*\.\.(?:[/\\][^\s'"<>;&|()]*)?)/g
const REDIRECT_TARGET_RE = /(?:^|[^0-9>&=-])>>?\s*(['"]?)([^\s'";&|()]+)\1/g

function checkCmdPaths(
  cmd: string,
  wt: string,
  policy: SandboxPolicy,
  home: string
): SandboxCheckResult {
  const roots = allowedRoots(policy, home)
  const canWt = resolveCanonicalPath(wt, undefined, home)
  for (const m of cmd.matchAll(TRAVERSAL_TOKEN_RE)) {
    const tok = m[1]
    if (!tok || tok.includes('...') || !/(?:^|[/\\])\.\.(?:[/\\]|$)/.test(tok)) {
      continue
    }
    const res = resolveCanonicalPath(tok, wt, home)
    const rc = validateReadPath(res, policy, { homeDir: home })
    if (!rc.allowed) {
      return rc
    }
    const relEscaped = !path.isAbsolute(expandUserPath(tok, home)) && !isPathWithinRoot(res, canWt)
    if (relEscaped || !roots.some((r) => isPathWithinRoot(res, r))) {
      return { allowed: false, reason: `Sandbox blocked path traversal outside roots: ${tok}` }
    }
  }
  for (const m of cmd.matchAll(REDIRECT_TARGET_RE)) {
    if (m[2] && !m[2].startsWith('&')) {
      const wc = validateWritePath(m[2], policy, { baseDir: wt, homeDir: home })
      if (!wc.allowed) {
        return wc
      }
    }
  }
  return { allowed: true }
}

export function validateCommandPolicy(
  cmd: string,
  wt: string,
  policy: SandboxPolicy,
  opts?: { homeDir?: string }
): SandboxCheckResult {
  const trimmed = cmd.trim()
  if (!trimmed) {
    return { allowed: false, reason: 'Sandbox rejected empty command' }
  }
  const home = opts?.homeDir ?? homedir()
  const wtCheck = validateWritePath(wt, policy, { homeDir: home })
  if (!wtCheck.allowed) {
    return wtCheck
  }
  const deniedRef = findDeniedRef(trimmed, policy, home)
  if (deniedRef) {
    return {
      allowed: false,
      reason: `Sandbox blocked access to denied credential path (${deniedRef})`
    }
  }
  for (const src of new Set([
    ...DEFAULT_BLOCKED_COMMAND_PATTERNS,
    ...policy.blockedCommandPatterns
  ])) {
    if (!src) {
      continue
    }
    try {
      if (new RegExp(src, 'i').test(trimmed)) {
        return {
          allowed: false,
          reason: `Sandbox blocked high-risk command matching policy pattern: ${src}`
        }
      }
    } catch {
      return { allowed: false, reason: `Invalid blockedCommandPattern regex: ${src}` }
    }
  }
  return checkCmdPaths(trimmed, wt, policy, home)
}

function resolveGitWritePaths(wt: string): { subpaths: string[]; literals: string[] } {
  const dotGit = path.join(wt, '.git')
  try {
    const isFile = fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()
    const ptr = isFile ? fs.readFileSync(dotGit, 'utf8').trim() : ''
    if (!ptr.startsWith('gitdir:')) {
      return { subpaths: [], literals: [] }
    }
    const gitDir = resolveCanonicalPath(ptr.slice('gitdir:'.length).trim(), wt)
    const commonFile = path.join(gitDir, 'commondir')
    if (!fs.existsSync(commonFile)) {
      return { subpaths: [gitDir], literals: [] }
    }
    const c = resolveCanonicalPath(fs.readFileSync(commonFile, 'utf8').trim(), gitDir)
    return {
      subpaths: [gitDir, path.join(c, 'objects'), path.join(c, 'refs'), path.join(c, 'logs')],
      literals: [path.join(c, 'packed-refs'), path.join(c, 'packed-refs.lock')]
    }
  } catch {
    return { subpaths: [], literals: [] }
  }
}

export function buildSeatbeltProfile(
  wt: string,
  policy: SandboxPolicy,
  opts?: { homeDir?: string }
): string {
  const home = opts?.homeDir ?? homedir()
  const esc = (v: string): string => v.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
  const canWt = resolveCanonicalPath(wt, undefined, home)
  const git = resolveGitWritePaths(canWt)
  const denied = [...new Set(deniedPaths(policy, home))].sort()
  const baseWrites = [canWt, path.resolve(wt), '/tmp', '/private/tmp']
  const writes = [
    ...new Set([...baseWrites, ...allowedRoots(policy, home), ...git.subpaths])
  ].sort()
  const lits = [...new Set(['/dev/null', '/dev/tty', ...git.literals])].sort()
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-read*',
    ...denied.map((p) => `  (subpath "${esc(p)}")`),
    ')',
    '(deny file-write*)',
    '(allow file-write*',
    ...writes.map((p) => `  (subpath "${esc(p)}")`),
    ...lits.map((p) => `  (literal "${esc(p)}")`),
    ')',
    ''
  ].join('\n')
}

export function resolveEffectiveSandboxBackend(
  req: SandboxBackend,
  env?: SandboxEnvironment
): 'seatbelt' | 'process-guarded' {
  const isMac = (env?.platform ?? process.platform) === 'darwin'
  const hasExec = env?.sandboxExecExists ?? fs.existsSync(MACOS_SANDBOX_EXEC_PATH)
  return req === 'seatbelt' && isMac && hasExec ? 'seatbelt' : 'process-guarded'
}

export function prepareSandboxedCommand(
  cmd: string,
  wt: string,
  policy: SandboxPolicy,
  env?: SandboxEnvironment
): PreparedSandboxInvocation {
  if (resolveEffectiveSandboxBackend(policy.backend, env) === 'seatbelt') {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'orca-aifc-seatbelt-'))
    const file = path.join(dir, 'sandbox.sb')
    fs.writeFileSync(file, buildSeatbeltProfile(wt, policy, { homeDir: env?.homeDir }), {
      mode: 0o600
    })
    const cleanup = (): void => fs.rmSync(dir, { recursive: true, force: true })
    const args = ['-f', file, '/bin/sh', '-c', cmd]
    return {
      program: MACOS_SANDBOX_EXEC_PATH,
      args,
      effectiveBackend: 'seatbelt',
      envOverrides: { TMPDIR: '/tmp' },
      cleanup
    }
  }
  const win = (env?.platform ?? process.platform) === 'win32'
  const program = win ? process.env.ComSpec || 'cmd.exe' : '/bin/sh'
  const args = win ? ['/d', '/s', '/c', cmd] : ['-c', cmd]
  return { program, args, effectiveBackend: 'process-guarded', envOverrides: {}, cleanup: () => {} }
}
