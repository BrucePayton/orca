import { constants } from 'node:fs'
import { lstat, open, realpath, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { getRepoRoutingConnectionId } from '../../../shared/execution-host/execution-host'
import type { Repo } from '../../../shared/repository/repo-types'

const marker = '<!-- orca:worker-routing:start -->'
const instructions = [
  marker,
  '',
  '## Orca worker routing',
  '',
  '- Follow the project’s explicit role assignments and provider restrictions first. Only delegate when permitted. Keep credentials and unrelated context out of worker prompts.',
  '- For a new supervised worker, preview with `orca orchestration worker-start --role auto --spec "<task>" --dry-run`. Check the provider and model, then omit `--dry-run` to launch. Pin `--agent` if the provider must stay fixed. If routing is unavailable, use the project’s explicit agent and model.',
  '- Choose `--role analysis` or `architecture` for Neon, `implementation` for Carbon, and `fix`, `review`, `acceptance` or `release` for Codex. For `test`, `docs` or `logs`, prefer DeepSeek when available. These are preferences and may change with quota and load.',
  '- Keep workers at most two levels deep. Avoid duplicate investigations. Above 150,000 context tokens, summarize before handing off. After two failures, review the cause before retrying.',
  '- Check outcomes and recorded usage with `orca orchestration worker-list --report usage --json`. Missing token counts are unknown.',
  '',
  '<!-- orca:worker-routing:end -->'
].join('\n')

async function appendInstructions(file: string) {
  const before = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') {
      throw error
    }
    return null
  })
  if (before && (!before.isFile() || before.nlink !== 1 || before.size > 1024 * 1024)) {
    return
  }
  const flags =
    constants.O_RDWR |
    constants.O_APPEND |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)
  const handle = await open(
    file,
    before ? flags : flags | constants.O_CREAT | constants.O_EXCL,
    0o644
  )
  try {
    const current = await handle.stat()
    if (
      !current.isFile() ||
      current.nlink !== 1 ||
      (before &&
        (before.dev !== current.dev || before.ino !== current.ino || before.size !== current.size))
    ) {
      return
    }
    const bytes = Buffer.alloc(current.size)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== bytes.length || bytes.includes(0)) {
      return
    }
    const original = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (original.includes('<!-- orca:worker-routing:')) {
      return
    }
    const eol = original.includes('\r\n') ? '\r\n' : '\n'
    const gap = original.length === 0 ? '' : original.endsWith('\n') ? eol : eol + eol
    if ((await handle.stat()).size !== current.size) {
      return
    }
    await handle.appendFile(`${gap}${instructions.replaceAll('\n', eol)}${eol}`)
  } finally {
    await handle.close()
  }
}

// Called on the host that validated the project path, never when hydrating a saved catalog.
export async function registerProjectWithInstructions(
  store: { addRepo(repo: Repo): void },
  repo: Repo
) {
  store.addRepo(repo)
  await ensureProjectInstructions(repo)
}

export async function ensureProjectInstructions(
  repo: Pick<Repo, 'path' | 'executionHostId' | 'connectionId'>
) {
  if (!path.isAbsolute(repo.path) || getRepoRoutingConnectionId(repo) !== null) {
    return
  }
  try {
    const root = await realpath(repo.path)
    if (root === path.parse(root).root || root === homedir()) {
      return
    }
    const lockPath = path.join(root, '.orca-worker-routing.lock')
    const lock = await open(lockPath, 'wx', 0o600)
    try {
      await appendInstructions(path.join(root, 'AGENTS.md'))
    } finally {
      await lock.close()
      await unlink(lockPath)
    }
  } catch (error) {
    console.warn('[worker-routing] Could not install project instructions', error)
  }
}
