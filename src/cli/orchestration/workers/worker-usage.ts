import type { OrchestrationWorkerReadResult } from '../../../shared/orchestration/workers/orchestration-worker-output'
import type { RuntimeClient } from '../../runtime/client'
import { workerSettings } from '../../../shared/orchestration/workers/worker-settings'
import type { WorkerListResult } from './worker-view-results'

type Row = WorkerListResult['workers'][number]
type Detail = {
  dispatch: { dispatchedAt?: string; completedAt?: string; depth?: number } | null
  worker: {
    startOptions?: {
      routedRole?: string
      agent?: string
      launch?: { effective?: { agent?: string } }
    }
  }
}

function timestamp(raw?: string) {
  if (!raw) {
    return null
  }
  const ms = Date.parse(/^\d{4}-\d\d-\d\d /.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw)
  return Number.isFinite(ms) ? ms : null
}

export async function readWorkerDetail(client: RuntimeClient, row: Row) {
  const detail = row.server
    ? null
    : await client
        .call<Detail>('orchestration.workerShow', { dispatch: row.dispatchId })
        .catch(() => null)
  const options = detail?.result.worker.startOptions
  const settings = workerSettings(options)
  const started = timestamp(detail?.result.dispatch?.dispatchedAt)
  const completed = timestamp(detail?.result.dispatch?.completedAt)
  return {
    taskId: row.taskId,
    dispatchId: row.dispatchId,
    state: row.workerState,
    role: options?.routedRole ?? null,
    agent:
      row.projection?.provider?.id ??
      options?.launch?.effective?.agent ??
      options?.agent ??
      'unknown',
    model:
      settings?.runtime?.model ??
      row.projection?.provider?.model ??
      settings?.configured?.model ??
      null,
    effort: settings?.runtime?.effort ?? settings?.configured?.effort ?? null,
    depth: detail?.result.dispatch?.depth ?? null,
    started,
    completed,
    durationMs:
      started !== null && completed !== null && completed >= started ? completed - started : null
  }
}

async function observedUsage(
  client: RuntimeClient,
  detail: Awaited<ReturnType<typeof readWorkerDetail>>
) {
  const { started, completed, dispatchId } = detail
  if (started === null || completed === null) {
    return null
  }
  const response = await client
    .call<OrchestrationWorkerReadResult>('orchestration.workerRead', {
      dispatch: dispatchId,
      source: 'transcript',
      limit: 100
    })
    .catch(() => null)
  const result = response?.result
  if (result?.source !== 'transcript' || result.sourceExact === false) {
    return null
  }
  const seen = new Set<string>()
  const counts = {
    inputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    outputTokens: 0
  }
  for (const message of result.transcript.messages) {
    if (
      message.role !== 'assistant' ||
      !message.usage ||
      message.timestamp === null ||
      message.timestamp < started ||
      message.timestamp > completed ||
      seen.has(message.id)
    ) {
      continue
    }
    seen.add(message.id)
    counts.inputTokens += message.usage.inputTokens
    counts.cacheReadInputTokens += message.usage.cacheReadInputTokens
    counts.cacheCreationInputTokens += message.usage.cacheCreationInputTokens
    counts.outputTokens += message.usage.outputTokens
  }
  return seen.size
    ? {
        ...counts,
        responses: seen.size,
        limited: result.transcript.limited || result.contentComplete !== true
      }
    : null
}

export async function workerUsageReport(client: RuntimeClient, rows: Row[]) {
  const tasks: (Awaited<ReturnType<typeof readWorkerDetail>> & {
    usage: Awaited<ReturnType<typeof observedUsage>>
  })[] = []
  for (let i = 0; i < rows.length; i += 3) {
    const batch = await Promise.all(
      rows.slice(i, i + 3).map(async (row) => {
        const detail = await readWorkerDetail(client, row)
        return { ...detail, usage: await observedUsage(client, detail) }
      })
    )
    tasks.push(...batch)
  }
  const groups = new Map<string, typeof tasks>()
  for (const task of tasks) {
    const key = JSON.stringify([task.agent, task.model])
    const group = groups.get(key) ?? []
    group.push(task)
    groups.set(key, group)
  }
  const summary = Array.from(groups.values(), (group) => {
    const succeeded = group.filter((t) => t.state === 'succeeded').length
    const failed = group.filter((t) => t.state === 'failed').length
    const durations = group.flatMap((t) => (t.durationMs === null ? [] : [t.durationMs]))
    const observed = group.flatMap((t) => (t.usage ? [t.usage] : []))
    return {
      agent: group[0].agent,
      model: group[0].model,
      dispatches: group.length,
      succeeded,
      failed,
      successPercent:
        succeeded + failed ? Math.round((100 * succeeded) / (succeeded + failed)) : null,
      meanDurationMs: durations.length
        ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
        : null,
      measured: observed.length,
      observedTokens: observed.length
        ? observed.reduce(
            (n, u) =>
              n +
              u.inputTokens +
              u.cacheReadInputTokens +
              u.cacheCreationInputTokens +
              u.outputTokens,
            0
          )
        : null
    }
  })
  return { summary, tasks }
}
